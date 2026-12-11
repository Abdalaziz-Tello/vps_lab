// certbot 2.9.0 with the nginx plugin. There is no DNS in the lab, so the CA can never validate a name: the
// request goes through the real prompts and fails with the real NXDOMAIN report, leaving nginx and
// /etc/letsencrypt/live untouched (real certbot rolls its temporary changes back). Only the account is kept.
import type { Ctx } from '../types';
import type { Machine } from '../core/machine';
import { register } from '../shell/registry';
import { loadNginx } from '../sim/nginx-conf';
import { SERVER_IP } from '../shell/exec';
import { strftime } from './system';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const LOG = '/var/log/letsencrypt/letsencrypt.log';
const SEP = '- '.repeat(39) + '-';
const COMMUNITY = `Ask for help or search for solutions at https://community.letsencrypt.org. See the logfile ${LOG} or re-run Certbot with -v for more details.`;
const USAGE_LINE = 'usage: certbot [SUBCOMMAND] [options] [-d DOMAIN] [-d DOMAIN] ...';
const TOS = 'https://letsencrypt.org/documents/LE-SA-v1.4-April-3-2024.pdf';

const HELP = `${USAGE_LINE}

Certbot can obtain and install HTTPS/TLS/SSL certificates.  By default,
it will attempt to use a webserver both for obtaining and installing the
certificate. The most common SUBCOMMANDS and flags are:

obtain, install, and renew certificates:
    (default) run   Obtain & install a certificate in your current webserver
    certonly        Obtain or renew a certificate, but do not install it
    renew           Renew all previously obtained certificates that are near expiry
    certificates    List certificates managed by Certbot

  --nginx             Use the Nginx plugin for authentication & installation
  -d DOMAIN, --domains DOMAIN, --domain DOMAIN
                        Domain names to apply.
  -m EMAIL, --email EMAIL
                        Email used for registration and recovery contact.
  --agree-tos         Agree to the ACME Subscriber Agreement
  -n, --non-interactive, --noninteractive
                        Run without ever asking for user input.
  --dry-run           Perform a test run of the client, obtaining test
                        (invalid) certificates but not saving them to disk.
`;

/** Subcommands the lab does not simulate (the ones that would create, change or delete certificates). */
const SUBCOMMANDS = new Set([
  'run', 'certonly', 'renew', 'certificates', 'install', 'delete', 'revoke', 'register', 'rollback', 'plugins', 'enhance',
  'update_account', 'show_account', 'unregister', 'reconfigure', 'update_symlinks', 'generate_csr'
]);
/** Simulated switches and options (value-taking ones listed in VALUE). */
const OWN = new Set([
  'nginx', 'n', 'non-interactive', 'noninteractive', 'agree-tos', 'no-eff-email', 'eff-email', 'dry-run',
  'register-unsafely-without-email', 'redirect', 'no-redirect', 'd', 'domain', 'domains', 'm', 'email', 'version', 'h', 'help'
]);
/** Real options that would change the outcome (another authenticator, other directories): [lab] note and fail. */
const BLOCKING = new Set([
  'standalone', 'webroot', 'apache', 'manual', 'dns-cloudflare', 'dns-route53', 'dns-digitalocean', 'dns-google',
  'preferred-challenges', 'authenticator', 'installer', 'a', 'i', 'w', 'webroot-path', 'config-dir', 'work-dir', 'logs-dir', 'csr',
  'http-01-port', 'https-port', 'server', 'manual-auth-hook', 'cert-path', 'key-path'
]);
/** Real options with no effect on a request that cannot be validated. */
const HARMLESS = new Set([
  'staging', 'test-cert', 'key-type', 'rsa-key-size', 'elliptic-curve', 'expand', 'force-renewal', 'cert-name', 'deploy-hook',
  'pre-hook', 'post-hook', 'renew-hook', 'hsts', 'no-hsts', 'uir', 'staple-ocsp', 'must-staple', 'no-verify-ssl', 'no-self-upgrade',
  'keep-until-expiring', 'keep', 'reinstall', 'reuse-key', 'no-autorenew', 'debug', 'text', 'v', 'verbose', 'q', 'quiet', 'debug-challenges',
  'allow-subset-of-names', 'disable-hook-validation', 'no-directory-hooks', 'preconfigured-renewal', 'rollback-checkpoints',
  'break-my-certs', 'issuance-timeout', 'max-log-backups', 'user-agent', 'no-bootstrap', 'eab-kid', 'eab-hmac-key'
]);
const VALUE = new Set([
  'd', 'domain', 'domains', 'm', 'email', 'w', 'webroot-path', 'a', 'i', 'authenticator', 'installer', 'preferred-challenges',
  'config-dir', 'work-dir', 'logs-dir', 'csr', 'http-01-port', 'https-port', 'server', 'key-type', 'rsa-key-size', 'elliptic-curve',
  'cert-name', 'deploy-hook', 'pre-hook', 'post-hook', 'renew-hook', 'manual-auth-hook', 'cert-path', 'key-path',
  'rollback-checkpoints', 'issuance-timeout', 'max-log-backups', 'user-agent', 'eab-kid', 'eab-hmac-key'
]);

interface Opts { sub: string | null; domains: string[]; email?: string; flags: Set<string>; bad: string[]; notes: string[]; blocking: string[] }

function parse(argv: string[]): Opts {
  const o: Opts = { sub: null, domains: [], flags: new Set(), bad: [], notes: [], blocking: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-') || a === '-') {
      if (o.sub === null && SUBCOMMANDS.has(a)) o.sub = a; else o.bad.push(a);
      continue;
    }
    const long = a.startsWith('--');
    // short options may carry their value glued on (-dexample.com) or be clustered (-nv)
    const eq = a.indexOf('=');
    let name = long ? a.slice(2, eq < 0 ? undefined : eq) : a.slice(1, 2);
    let val = long && eq >= 0 ? a.slice(eq + 1) : !long && a.length > 2 && VALUE.has(name) ? a.slice(2) : undefined;
    if (!long && a.length > 2 && !VALUE.has(name)) {
      for (const c of a.slice(1)) { if (OWN.has(c) || HARMLESS.has(c)) o.flags.add(c); else o.bad.push(`-${c}`); }
      continue;
    }
    const known = OWN.has(name) || BLOCKING.has(name) || HARMLESS.has(name) || /^dns-[a-z0-9-]+/.test(name);
    if (!known) { o.bad.push(a); continue; }
    if (VALUE.has(name) && val === undefined) val = argv[++i] ?? '';
    if (BLOCKING.has(name) || name.startsWith('dns-')) { o.blocking.push(`${long ? '--' : '-'}${name}`); continue; }
    if (HARMLESS.has(name)) { o.notes.push(`option ${long ? '--' : '-'}${name} is not simulated in this lab`); continue; }
    o.flags.add(name);
    if (name === 'd' || name === 'domain' || name === 'domains') o.domains.push(...(val ?? '').split(/[,\s]+/).filter(Boolean));
    else if (name === 'm' || name === 'email') o.email = val;
  }
  return o;
}

const log = (m: Machine, level: string, msg: string): void => {
  try { m.fs.writeFile(LOG, `${strftime('%F %T', m.now())},000:${level}:certbot._internal.main:${msg}\n`, ROOT, { append: true }); } catch { /* log dir missing: nothing to keep */ }
};

const missingFlag = (ctx: Ctx, text: string, flag: string): number => {
  ctx.err(`An unexpected error occurred:\ncertbot.errors.MissingCommandlineFlag: Missing command line flag or config entry ` +
      `for this setting:\n${text}\n\n(You can set this with the ${flag} flag)\n${COMMUNITY}\n`);
  return 1;
};
const failed = (ctx: Ctx, msg: string): number => { ctx.err(`An unexpected error occurred:\n${msg}\n${COMMUNITY}\n`); return 1; };

function domainProblem(d: string): string | null {
  if (/^\d+(\.\d+){3}$/.test(d) || d.includes(':')) return `Requested name ${d} is an IP address. The Let's Encrypt certificate authority will not issue certificates for a bare IP address.`;
  const labels = d.split('.');
  if (labels.length < 2 || labels.some((l) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return `Requested domain ${d} is not a valid domain name.`;
  return null;
}

/** Names the nginx plugin offers: the server_names of the configuration on disk. */
function nginxNames(m: Machine): string[] {
  const names = loadNginx(m.fs).servers.flatMap((s) => s.serverNames);
  return [...new Set(names.filter((n) => n && n !== '_' && !/[*~]/.test(n) && !domainProblem(n)))];
}

async function yesNo(ctx: Ctx): Promise<boolean | null> {
  for (;;) {
    const v = await ctx.tty.readLine('(Y)es/(N)o: ');
    if (v === null) return null;
    if (/^(y|yes)$/i.test(v.trim())) return true;
    if (/^(n|no)$/i.test(v.trim())) return false;
  }
}

/** Registers the ACME account on first use (email, terms, EFF). Returns an exit code when it stops the run. */
async function account(ctx: Ctx, o: Opts, server: string): Promise<number | null> {
  const dir = `/etc/letsencrypt/accounts/${server}/directory`;
  const fs = ctx.m.fs;
  if (fs.exists(dir) && fs.readdir(dir, ROOT).length) return null;
  const quiet = o.flags.has('n') || o.flags.has('non-interactive') || o.flags.has('noninteractive');
  let email = o.email;
  if (email === undefined && !o.flags.has('register-unsafely-without-email')) {
    const q = 'Enter email address (used for urgent renewal and security notices)';
    if (quiet) return missingFlag(ctx, q, '--email');
    let prefix = '';
    for (;;) {
      ctx.out(`${prefix}${q}\n`);
      const v = await ctx.tty.readLine(" (Enter 'c' to cancel): ");
      if (v === null) { ctx.err('Exiting due to user request.\n'); return 1; }
      if (v.trim().toLowerCase() === 'c') return failed(ctx, 'certbot.errors.Error: An e-mail address or --register-unsafely-without-email must be provided.');
      if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.trim())) { email = v.trim(); break; }
      prefix = 'There seem to be problems with that address. ';
    }
  }
  if (!o.flags.has('agree-tos')) {
    const tos = `Please read the Terms of Service at\n${TOS}. You must\nagree in order to register with the ACME server. Do you agree?`;
    if (quiet) return missingFlag(ctx, tos, '--agree-tos');
    ctx.out(`\n${SEP}\n${tos}\n${SEP}\n`);
    const yes = await yesNo(ctx);
    if (yes === null) { ctx.err('Exiting due to user request.\n'); return 1; }
    if (!yes) return failed(ctx, 'certbot.errors.Error: Registration cannot proceed without accepting Terms of Service.');
  }
  if (!quiet && email !== undefined && !o.flags.has('no-eff-email') && !o.flags.has('eff-email')) {
    ctx.out(`\n${SEP}\nWould you be willing, once your first certificate is successfully issued, to\nshare your email address ` +
        `with the Electronic Frontier Foundation, a founding\npartner of the Let's Encrypt project and the non-profit organization ` +
        `that\ndevelops Certbot? We'd like to send you email about our work encrypting the web,\nEFF news, campaigns, and ` +
        `ways to support digital freedom.\n${SEP}\n`);
    if ((await yesNo(ctx)) === null) { ctx.err('Exiting due to user request.\n'); return 1; }
  }
  let h = 0;
  for (const ch of `${email ?? ''}${ctx.m.now()}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const id = (h.toString(16).padStart(8, '0')).repeat(4);
  fs.mkdir(`${dir}/${id}`, ROOT, { parents: true, mode: 0o700 });
  const contact = email === undefined ? '[]' : `["mailto:${email}"]`;
  fs.writeFile(`${dir}/${id}/regr.json`, `{"body": {"contact": ${contact}}, "uri": "https://${server}/acme/acct/${h}"}`, ROOT, { mode: 0o600 });
  fs.writeFile(`${dir}/${id}/meta.json`, `{"creation_dt": "${strftime('%FT%TZ', ctx.m.now())}", "creation_host": "vps"}`, ROOT, { mode: 0o600 });
  log(ctx.m, 'INFO', 'Account registered.');
  ctx.out('Account registered.\n');
  return null;
}

async function pickNames(ctx: Ctx, o: Opts): Promise<string[] | number> {
  const quiet = o.flags.has('n') || o.flags.has('non-interactive') || o.flags.has('noninteractive');
  const found = nginxNames(ctx.m);
  if (!found.length) {
    const q = 'No names were found in your configuration files. Please enter in your domain\nname(s) (comma and/or space separated) ';
    if (quiet) return missingFlag(ctx, q, '--domains');
    const v = await ctx.tty.readLine(`${q} (Enter 'c' to cancel): `);
    if (v === null || v.trim().toLowerCase() === 'c') return failed(ctx, 'certbot.errors.Error: Please specify --domains, or --installer that will help in domain names autodiscovery, or ' +
        '--cert-name for an existing certificate name.');
    return v.split(/[,\s]+/).filter(Boolean).map((d) => d.toLowerCase());
  }
  const head = `Which names would you like to activate HTTPS for?\nWe recommend selecting either all domains, or all domains in ` +
      `a VirtualHost/server block.\n${SEP}\n${found.map((n, i) => `${i + 1}: ${n}`).join('\n')}\n${SEP}\n`;
  if (quiet) return missingFlag(ctx, head.trimEnd().split('\n')[0], '--domains');
  ctx.out(head);
  for (;;) {
    const v = await ctx.tty.readLine("Select the appropriate numbers separated by commas and/or spaces, or leave input\nblank to select all options shown (Enter 'c' to cancel): ");
    if (v === null || v.trim().toLowerCase() === 'c') { ctx.err('Exiting due to user request.\n'); return 1; }
    const picks = v.split(/[,\s]+/).filter(Boolean).map(Number);
    if (picks.every((n) => Number.isInteger(n) && n >= 1 && n <= found.length)) return picks.length ? picks.map((n) => found[n - 1]) : found;
    ctx.out(`\n${SEP}\nError: Invalid choice. Try again.\n`);
  }
}

const summarize = (d: string[]): string => (d.length === 1 ? d[0] : d.length === 2 ? d.join(' and ') : `${d[0]} and ${d.length - 1} more domains`);

async function obtain(ctx: Ctx, o: Opts): Promise<number> {
  const m = ctx.m;
  const sub = o.sub ?? 'run';
  if (!o.flags.has('nginx')) {
    ctx.note('certbot without --nginx opens the plugin menu, which is not simulated; use certbot --nginx -d your-domain');
    return 1;
  }
  if (!('python3-certbot-nginx' in m.s.packages)) {
    ctx.err('The requested nginx plugin does not appear to be installed\n');
    return 1;
  }
  if (!('nginx' in m.s.packages) && !('nginx-core' in m.s.packages)) {
    ctx.err("The nginx plugin is not working; there may be problems with your existing configuration.\nThe error was: NoInstallationError(\"Could " +
        "not find a usable 'nginx' binary. Ensure nginx exists, the binary is executable, and your PATH is set correctly.\")\n");
    return 1;
  }
  for (const d of o.domains) {
    const p = d.includes('*') ? null : domainProblem(d.toLowerCase());
    if (d.includes('*')) { ctx.note('wildcard names need a DNS plugin, which is not simulated in this lab'); return 1; }
    if (p) return failed(ctx, `certbot.errors.ConfigurationError: ${p}`);
  }
  const dry = o.flags.has('dry-run');
  const code = await account(ctx, o, dry ? 'acme-staging-v02.api.letsencrypt.org' : 'acme-v02.api.letsencrypt.org');
  if (code !== null) return code;
  let domains = [...new Set(o.domains.map((d) => d.toLowerCase()))];
  if (!domains.length) {
    const picked = await pickNames(ctx, o);
    if (typeof picked === 'number') return picked;
    domains = picked;
    for (const d of domains) { const p = domainProblem(d); if (p) return failed(ctx, `certbot.errors.ConfigurationError: ${p}`); }
  }
  ctx.out(`${dry ? 'Simulating a certificate request for' : 'Requesting a certificate for'} ${summarize(domains)}\n`);
  log(m, 'DEBUG', `${sub} ${domains.join(' ')}: DNS problem: NXDOMAIN`);
  const detail = (d: string): string => `  Domain: ${d}\n  Type:   dns\n  Detail: DNS problem: NXDOMAIN looking up A for ${d} - check that a DNS record ` +
      `exists for this domain; DNS problem: NXDOMAIN looking up AAAA for ${d} - check that a DNS record exists for this ` +
      `domain\n`;
  ctx.err(`\nCertbot failed to authenticate some domains (authenticator: nginx). The Certificate Authority reported these ` +
      `problems:\n${domains.map(detail).join('\n')}\nHint: The Certificate Authority failed to verify the temporary nginx ` +
      `configuration changes made by Certbot. Ensure the listed domains point to this nginx server and that it can accept ` +
      `inbound connections from the internet.\n\nSome challenges have failed.\n${COMMUNITY}\n`);
  ctx.note(`there is no public DNS in this lab, so no certificate can be issued. On a real server, first point the domain's A record at ${SERVER_IP}, then run certbot again`);
  return 1;
}

register('certbot', async (ctx) => {
  const o = parse(ctx.argv.slice(1));
  if (o.flags.has('version')) { ctx.out('certbot 2.9.0\n'); return 0; }
  if (o.flags.has('h') || o.flags.has('help')) { ctx.out(HELP); return 0; }
  if (o.bad.length) { ctx.err(`${USAGE_LINE}\ncertbot: error: unrecognized arguments: ${o.bad.join(' ')}\n`); return 2; }
  if (ctx.cred.uid !== 0) {
    ctx.err("The following error was encountered:\n[Errno 13] Permission denied: '/var/log/letsencrypt/.certbot.lock'\nEither " +
        "run as root, or set --config-dir, --work-dir, and --logs-dir to writeable paths.\n");
    return 1;
  }
  if (o.blocking.length) {
    for (const f of o.blocking) ctx.note(`option ${f} is not simulated in this lab`);
    return 1;
  }
  const sub = o.sub ?? 'run';
  if (!['run', 'certonly', 'renew', 'certificates'].includes(sub)) { ctx.note(`certbot ${sub} is not simulated in this lab`); return 1; }
  if (o.sub === 'certonly' && !o.flags.has('nginx')) { ctx.note('certbot certonly needs an authenticator; only --nginx is simulated'); return 1; }
  ctx.m.fs.mkdir('/var/lib/letsencrypt', ROOT, { parents: true, mode: 0o755 });
  ctx.m.fs.mkdir('/var/log/letsencrypt', ROOT, { parents: true, mode: 0o755 });
  if (!ctx.m.fs.exists(LOG)) ctx.m.fs.writeFile(LOG, '', ROOT, { mode: 0o644 });
  log(ctx.m, 'DEBUG', `Arguments: ${JSON.stringify(ctx.argv.slice(1))}`);
  log(ctx.m, 'DEBUG', 'certbot version: 2.9.0');
  for (const n of o.notes) ctx.note(n);
  ctx.out(`Saving debug log to ${LOG}\n`);
  if (sub === 'certificates') { ctx.out(`\n${SEP}\nNo certificates found.\n${SEP}\n`); return 0; }
  if (sub === 'renew') { ctx.out(`\n${SEP}\nNo ${o.flags.has('dry-run') ? 'simulated renewals' : 'renewals'} were attempted.\n${SEP}\n`); return 0; }
  return obtain(ctx, o);
}, { pkg: 'certbot' });
