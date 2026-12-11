import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';

const ROOT = { uid: 0, gid: 0, groups: [0] };
async function withCertbot(opts: { plugin?: boolean; nginx?: boolean; user?: string } = {}) {
  const l = await lab(opts.user ? { user: opts.user } : {});
  l.m.installPackage('certbot');
  if (opts.plugin !== false) l.m.installPackage('python3-certbot-nginx');
  if (opts.nginx !== false) l.m.installPackage('nginx');
  return l;
}
const live = (m: { fs: { exists(p: string): boolean } }) => m.fs.exists('/etc/letsencrypt/live');

describe('certbot', () => {
  it('not installed: the apt hint', async () => {
    const { run } = await lab();
    const r = await run('certbot --version');
    expect(r.exit).toBe(127);
    expect(r.out).toContain('apt install certbot');
  });
  it('--version', async () => {
    const { run } = await withCertbot({ user: 'deploy' });
    expect(await run('certbot --version')).toEqual({ out: 'certbot 2.9.0\n', exit: 0 });
  });
  it('non-root cannot take the lock', async () => {
    const { run } = await withCertbot({ user: 'deploy' });
    const r = await run('certbot --nginx -d example.com');
    expect(r.exit).toBe(1);
    expect(r.out).toBe("The following error was encountered:\n[Errno 13] Permission denied: '/var/log/letsencrypt/.certbot.lock'\nEither run as root, or set --config-dir, --work-dir, and --logs-dir to writeable paths.\n");
  });
  it('--nginx without the plugin', async () => {
    const { run } = await withCertbot({ plugin: false });
    const r = await run('certbot --nginx -d example.com');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('The requested nginx plugin does not appear to be installed');
  });
  it('plugin without nginx itself', async () => {
    const { run } = await withCertbot({ nginx: false });
    const r = await run('certbot --nginx -d example.com', ['a@b.co', 'y', 'n']);
    expect(r.exit).toBe(1);
    expect(r.out).toContain('The nginx plugin is not working; there may be problems with your existing configuration.');
  });
  it('first run asks email, terms, EFF; the domain has no DNS: NXDOMAIN, exit 1, nothing deployed', async () => {
    const { run, m, tty, log } = await withCertbot();
    const conf = m.fs.readFile('/etc/nginx/sites-available/default', ROOT);
    const r = await run('certbot --nginx -d example.com -d www.example.com', ['me@example.com', 'y', 'n']);
    expect(r.exit).toBe(1);
    expect(r.out).toContain('Saving debug log to /var/log/letsencrypt/letsencrypt.log');
    expect(r.out).toContain('Enter email address (used for urgent renewal and security notices)');
    expect(r.out).toContain('(Y)es/(N)o: ');
    expect(r.out).toContain('Account registered.');
    expect(r.out).toContain('Requesting a certificate for example.com and www.example.com');
    expect(r.out).toContain('Certbot failed to authenticate some domains (authenticator: nginx). The Certificate Authority reported these problems:\n  Domain: example.com\n  Type:   dns\n  Detail: DNS problem: NXDOMAIN looking up A for example.com - check that a DNS record exists for this domain');
    expect(r.out).toContain('  Domain: www.example.com\n');
    expect(r.out).toContain('Hint: The Certificate Authority failed to verify the temporary nginx configuration changes made by Certbot.');
    expect(r.out).toContain('Some challenges have failed.');
    expect(r.out).toContain('[lab] ');
    expect(live(m)).toBe(false);
    expect(m.fs.readFile('/etc/nginx/sites-available/default', ROOT)).toBe(conf);
    expect(m.fs.exists('/var/log/letsencrypt/letsencrypt.log')).toBe(true);
    expect(tty.prompts.length).toBe(3);
    expect(log.at(-1)!.line).toBe('certbot --nginx -d example.com -d www.example.com');
    expect(log.every((e) => !e.line.includes('[secret]'))).toBe(true);
  });
  it('the account is kept: a second run does not ask again', async () => {
    const { run } = await withCertbot();
    await run('certbot --nginx -d example.com', ['me@example.com', 'y', 'n']);
    const r = await run('certbot --nginx -d example.com');
    expect(r.out).not.toContain('Enter email address');
    expect(r.out).toContain('Requesting a certificate for example.com');
    expect(r.exit).toBe(1);
  });
  it('declining the terms stops', async () => {
    const { run, m } = await withCertbot();
    const r = await run('certbot --nginx -d example.com', ['me@example.com', 'n']);
    expect(r.exit).toBe(1);
    expect(r.out).toContain('Registration cannot proceed without accepting Terms of Service.');
    expect(m.fs.exists('/etc/letsencrypt/accounts/acme-v02.api.letsencrypt.org')).toBe(false);
  });
  it('cancelling the email prompt', async () => {
    const { run } = await withCertbot();
    const r = await run('certbot --nginx -d example.com', ['c']);
    expect(r.exit).toBe(1);
    expect(r.out).toContain('An e-mail address or --register-unsafely-without-email must be provided.');
  });
  it('-m --agree-tos --no-eff-email skip every prompt', async () => {
    const { run, tty } = await withCertbot();
    const r = await run('certbot --nginx -n -m me@example.com --agree-tos --no-eff-email -d example.com');
    expect(tty.prompts.length).toBe(0);
    expect(r.out).toContain('NXDOMAIN looking up A for example.com');
    expect(r.exit).toBe(1);
  });
  it('--non-interactive without an email', async () => {
    const { run } = await withCertbot();
    const r = await run('certbot --nginx -n --agree-tos -d example.com');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('Missing command line flag or config entry for this setting:');
  });
  it('--dry-run says simulating', async () => {
    const { run } = await withCertbot();
    const r = await run('certbot --nginx --dry-run -m a@b.co --agree-tos -n -d example.com');
    expect(r.out).toContain('Simulating a certificate request for example.com');
    expect(r.exit).toBe(1);
  });
  it('bad domains', async () => {
    const { run } = await withCertbot();
    const ip = await run('certbot --nginx -d 203.0.113.10');
    expect(ip.exit).toBe(1);
    expect(ip.out).toContain("Requested name 203.0.113.10 is an IP address. The Let's Encrypt certificate authority will not issue certificates for a bare IP address.");
    const bad = await run('certbot --nginx -d exa_mple.com');
    expect(bad.out).toContain('Requested domain exa_mple.com is not a valid domain name.');
  });
  it('no -d: offers the server_names of the nginx configuration', async () => {
    const { run, m } = await withCertbot();
    m.fs.writeFile('/etc/nginx/sites-available/default', 'server {\n  listen 80;\n  server_name shop.example.org;\n  root /var/www/html;\n}\n', ROOT);
    const r = await run('certbot --nginx -m a@b.co --agree-tos -n');
    expect(r.out).toContain('Which names would you like to activate HTTPS for?');
    const r2 = await run('certbot --nginx -m a@b.co --agree-tos', ['1']);
    expect(r2.out).toContain('1: shop.example.org');
    expect(r2.out).toContain('Requesting a certificate for shop.example.org');
  });
  it('certificates and renew with nothing issued', async () => {
    const { run } = await withCertbot();
    const c = await run('certbot certificates');
    expect(c.exit).toBe(0);
    expect(c.out).toContain('No certificates found.');
    const r = await run('certbot renew --dry-run');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('No simulated renewals were attempted.');
    expect((await run('certbot renew')).out).toContain('No renewals were attempted.');
  });
  it('flags: unknown is an error, real but unsimulated authenticators fail with a note', async () => {
    const { run } = await withCertbot();
    const u = await run('certbot --nginx --bogus -d example.com');
    expect(u.exit).toBe(2);
    expect(u.out).toContain('certbot: error: unrecognized arguments: --bogus');
    const s = await run('certbot --standalone -d example.com');
    expect(s.exit).toBe(1);
    expect(s.out).toContain('[lab] option --standalone is not simulated in this lab');
    const c = await run('certbot certonly --webroot -w /var/www/html -d example.com');
    expect(c.exit).toBe(1);
    expect(c.out).toContain('[lab]');
    const k = await run('certbot --nginx --key-type ecdsa -m a@b.co --agree-tos -n -d example.com');
    expect(k.out).toContain('[lab] option --key-type is not simulated in this lab');
  });
});

describe('certbot parser and log dir', () => {
  it.each(['--keep-until-expiring', '--keep', '--reinstall'])('%s is a switch: it does not swallow -d', async (f) => {
    const { run } = await withCertbot();
    const r = await run(`certbot --nginx ${f} -m a@b.co --agree-tos -n -d example.com`);
    expect(r.out).not.toContain('unrecognized arguments');
    expect(r.out).toContain('NXDOMAIN looking up A for example.com');
  });
  it('recreates a missing /var/log/letsencrypt', async () => {
    const { run, m } = await withCertbot();
    for (const f of m.fs.readdir('/var/log/letsencrypt', ROOT)) m.fs.unlink(`/var/log/letsencrypt/${f}`, ROOT);
    m.fs.rmdir('/var/log/letsencrypt', ROOT);
    const r = await run('certbot certificates');
    expect(r.exit).toBe(0);
    expect(m.fs.exists('/var/log/letsencrypt/letsencrypt.log')).toBe(true);
  });
});

describe('fail2ban-client', () => {
  it('service stopped: no socket', async () => {
    const { run } = await lab();
    await run('apt install -y fail2ban');
    await run('systemctl stop fail2ban');
    const r = await run('fail2ban-client status');
    expect(r.exit).toBe(255);
    expect(r.out).toMatch(/ERROR {3}Failed to access socket path: \/var\/run\/fail2ban\/fail2ban\.sock\. Is fail2ban running\?\n$/);
  });
  it('non-root: permission denied on the socket', async () => {
    const { run, m } = await lab({ user: 'deploy' });
    m.installPackage('fail2ban');
    const r = await run('fail2ban-client status');
    expect(r.exit).toBe(255);
    expect(r.out).toContain('Permission denied to socket: /var/run/fail2ban/fail2ban.sock, (you must be root)');
  });
  it('status lists the sshd jail Ubuntu enables', async () => {
    const { run } = await lab();
    await run('apt install -y fail2ban');
    expect((await run('fail2ban-client status')).out).toBe('Status\n|- Number of jail:\t1\n`- Jail list:\tsshd\n');
    const j = await run('fail2ban-client status sshd');
    expect(j.exit).toBe(0);
    expect(j.out).toContain('Status for the jail: sshd\n|- Filter\n|  |- Currently failed:\t0\n|  |- Total failed:\t0\n');
    expect(j.out).toContain('`- Actions\n   |- Currently banned:\t0\n   |- Total banned:\t0\n   `- Banned IP list:\t\n');
    const bad = await run('fail2ban-client status nope');
    expect(bad.exit).toBe(255);
    expect(bad.out).toBe("Sorry but the jail 'nope' does not exist\n");
  });
  it('jail.local changes apply on restart, not before', async () => {
    const { run, m } = await lab();
    await run('apt install -y fail2ban');
    m.fs.writeFile('/etc/fail2ban/jail.local', '[sshd]\nenabled = false\n', ROOT);
    expect((await run('fail2ban-client status')).out).toContain('Jail list:\tsshd');
    await run('systemctl restart fail2ban');
    expect((await run('fail2ban-client status')).out).toBe('Status\n|- Number of jail:\t0\n`- Jail list:\t\n');
  });
  it('ping, version, unsimulated verbs', async () => {
    const { run } = await lab();
    await run('apt install -y fail2ban');
    expect((await run('fail2ban-client ping')).out).toBe('Server replied: pong\n');
    expect((await run('fail2ban-client --version')).out).toContain('Fail2Ban v1.0.2');
    const u = await run('fail2ban-client set sshd banip 1.2.3.4');
    expect(u.exit).toBe(1);
    expect(u.out).toContain('[lab]');
  });
});

describe('man pages for the Batch 2 commands', () => {
  it.each(['git', 'node', 'npm', 'pm2', 'docker', 'docker-compose', 'psql', 'mysql', 'redis-cli', 'certbot', 'fail2ban-client'])('%s', async (name) => {
    const { run } = await lab();
    const r = await run(`man ${name}`);
    expect(r.exit).toBe(0);
    expect(r.out).toContain('NAME\n       ');
    expect(r.out).toContain('SYNOPSIS');
  });
});
