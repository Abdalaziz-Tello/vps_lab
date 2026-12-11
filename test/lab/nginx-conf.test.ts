import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { Machine } from '../../src/lab/core/machine';
import { loadNginx, nginxSites } from '../../src/lab/sim/nginx-conf';
import { rebootMachine } from '../../src/lab/commands/system';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const OK = 'nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\nnginx: configuration file /etc/nginx/nginx.conf test is successful\n';
const FAILED = 'nginx: configuration file /etc/nginx/nginx.conf test failed\n';
const APP = '/etc/nginx/sites-enabled/app';

function machine(): Machine {
  const m = Machine.fresh(() => Date.UTC(2026, 10, 30, 10, 0, 0));
  m.installPackage('nginx');
  return m;
}

/** Writes sites-available/<name> and enables it with a symlink, like the course does. */
function site(m: Machine, text: string, name = 'app'): void {
  m.fs.writeFile(`/etc/nginx/sites-available/${name}`, text, ROOT);
  m.fs.symlink(`/etc/nginx/sites-available/${name}`, `/etc/nginx/sites-enabled/${name}`, ROOT);
}

const load = (m: Machine) => loadNginx(m.fs);
const firstError = (text: string, name = 'app') => { const m = machine(); site(m, text, name); return load(m); };

describe('loadNginx: the Ubuntu seed', () => {
  it('parses the stock config: one default server on port 80', () => {
    const r = load(machine());
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.servers).toHaveLength(1);
    const s = r.servers[0];
    expect(s.listen).toEqual([
      expect.objectContaining({ port: 80, defaultServer: true, ipv6: false }),
      expect.objectContaining({ port: 80, defaultServer: true, ipv6: true }),
    ]);
    expect(s.root).toBe('/var/www/html');
    expect(s.serverNames).toEqual(['_']);
    expect(s.index).toEqual(['index.html', 'index.htm', 'index.nginx-debian.html']);
    expect(s.locations).toEqual([expect.objectContaining({ match: '/', modifier: '', tryFiles: ['$uri', '$uri/', '=404'] })]);
    expect(s.file).toBe('/etc/nginx/sites-enabled/default');
    expect(s.line).toBe(21);
    expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the hash changes with any included file', () => {
    const m = machine();
    const a = load(m).hash;
    m.fs.writeFile('/etc/nginx/proxy_params', 'proxy_set_header Host $host;\n', ROOT);
    expect(load(m).hash).toBe(a); // proxy_params is not included by the stock config
    m.fs.writeFile('/etc/nginx/mime.types', 'types {\n    text/html html;\n}\n', ROOT);
    expect(load(m).hash).not.toBe(a);
  });
});

describe('loadNginx: broken student configs (exact nginx 1.24 errors)', () => {
  it('missing ; after root, next line is a directive: root gets extra arguments', () => {
    const r = firstError('server {\n    listen 80;\n    server_name example.com;\n    root /var/www/app\n    index index.html;\n\n    location / {\n        try_files $uri $uri/ =404;\n    }\n}\n');
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual([`nginx: [emerg] invalid number of arguments in "root" directive in ${APP}:5`]);
  });

  it('missing ; after root, next line opens a block: not terminated', () => {
    const r = firstError('server {\n    listen 80;\n    server_name example.com;\n    root /var/www/app\n    location / {\n        try_files $uri $uri/ =404;\n    }\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] directive "root" is not terminated by ";" in ${APP}:5`]);
  });

  it('missing ; on the last directive before }', () => {
    const r = firstError('server {\n    listen 80;\n    location / {\n        try_files $uri $uri/ =404\n    }\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] unexpected "}" in ${APP}:5`]);
  });

  it('missing ; after server_name swallows the next line (warning only, real nginx)', () => {
    const r = firstError('server {\n    listen 80;\n    server_name example.com\n    root /var/www/app;\n}\n');
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([`nginx: [warn] server name "/var/www/app" has suspicious symbols in ${APP}:4`]);
    const s = r.servers.find((x) => x.file === APP)!;
    expect(s.serverNames).toEqual(['example.com', 'root', '/var/www/app']);
  });

  it('missing ; after listen: invalid parameter', () => {
    const r = firstError('server {\n    listen 80\n    server_name example.com;\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] invalid parameter "server_name" in ${APP}:3`]);
  });

  it('extra } at the end of the site file', () => {
    const r = firstError('server {\n    listen 80;\n    location / {\n        root /var/www/app;\n    }\n}\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] unexpected "}" in ${APP}:7`]);
  });

  it('missing closing }', () => {
    const r = firstError('server {\n    listen 80;\n    location / {\n        root /var/www/app;\n    }\n');
    expect(r.errors).toEqual([`nginx: [emerg] unexpected end of file, expecting "}" in ${APP}:6`]);
  });

  it('missing ; on the last line of the file', () => {
    const r = firstError('server {\n    listen 80;\n}\nclient_max_body_size 10m');
    expect(r.errors).toEqual([`nginx: [emerg] unexpected end of file, expecting ";" or "}" in ${APP}:4`]);
  });

  it('typo in a directive name', () => {
    const r = firstError('server {\n    listen 80;\n    server_nam example.com;\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] unknown directive "server_nam" in ${APP}:3`]);
  });

  it('location outside server', () => {
    const r = firstError('location / {\n    proxy_pass http://localhost:3000;\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] "location" directive is not allowed here in ${APP}:1`]);
  });

  it('listen 80 default_server twice (copied the default site)', () => {
    const r = firstError('server {\n\tlisten 80 default_server;\n\tserver_name example.com;\n\troot /var/www/app;\n}\n');
    // sites-enabled/* is sorted: app comes before default, so default's listen is the duplicate
    expect(r.errors).toEqual(['nginx: [emerg] a duplicate default server for 0.0.0.0:80 in /etc/nginx/sites-enabled/default:22']);
  });

  it('duplicate default server inside one file is reported at the second listen', () => {
    const m = machine();
    m.fs.unlink('/etc/nginx/sites-enabled/default', ROOT);
    site(m, 'server {\n    listen 80 default_server;\n}\nserver {\n    listen 80 default_server;\n}\n');
    expect(load(m).errors).toEqual([`nginx: [emerg] a duplicate default server for 0.0.0.0:80 in ${APP}:5`]);
  });

  it('symlink in sites-enabled to a file that does not exist', () => {
    const m = machine();
    m.fs.symlink('/etc/nginx/sites-available/app', APP, ROOT);
    const r = load(m);
    expect(r.errors).toEqual([`nginx: [emerg] open() "${APP}" failed (2: No such file or directory) in /etc/nginx/nginx.conf:60`]);
  });

  it('relative symlink created from the wrong directory (dangling)', () => {
    const m = machine();
    m.fs.writeFile('/etc/nginx/sites-available/app', 'server { listen 8080; }\n', ROOT);
    m.fs.symlink('sites-available/app', APP, ROOT);
    expect(load(m).errors[0]).toBe(`nginx: [emerg] open() "${APP}" failed (2: No such file or directory) in /etc/nginx/nginx.conf:60`);
  });

  it('proxy_pass to a host nginx cannot resolve', () => {
    const r = firstError('server {\n    listen 80;\n    server_name example.com;\n\n    location / {\n        proxy_pass http://app:3000;\n    }\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] host not found in upstream "app" in ${APP}:6`]);
  });

  it('proxy_pass to localhost, an IP or an upstream block is fine', () => {
    const r = firstError('upstream backend {\n    server 127.0.0.1:3000;\n}\nserver {\n    listen 8080;\n    location / { proxy_pass http://localhost:3000; }\n    location /api/ { proxy_pass http://backend; }\n    location /b/ { proxy_pass http://127.0.0.1:4000/; }\n    location /c/ { proxy_pass http://[::1]:5000; }\n}\n');
    expect(r.errors).toEqual([]);
    const s = r.servers.find((x) => x.file === APP)!;
    expect(s.locations.map((l) => l.proxyPass)).toEqual(['http://localhost:3000', 'http://backend', 'http://127.0.0.1:4000/', 'http://[::1]:5000']);
  });

  it('upstream server that does not resolve', () => {
    const r = firstError('upstream backend {\n    server app:3000;\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] host not found in upstream "app:3000" in ${APP}:2`]);
  });

  it('proxy_pass without http://', () => {
    const r = firstError('server {\n    listen 8080;\n    location / {\n        proxy_pass localhost:3000;\n    }\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] invalid URL prefix in ${APP}:4`]);
  });

  it('same server_name in two files: warning, config still ok', () => {
    const m = machine();
    site(m, 'server {\n    listen 80;\n    server_name example.com;\n}\n', 'app');
    site(m, 'server {\n    listen 80;\n    server_name example.com www.example.com;\n}\n', 'app2');
    const r = load(m);
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual(['nginx: [warn] conflicting server name "example.com" on 0.0.0.0:80, ignored']);
  });

  it('listen port errors', () => {
    expect(firstError('server {\n    listen 80a;\n}\n').errors).toEqual([`nginx: [emerg] host not found in "80a" of the "listen" directive in ${APP}:2`]);
    expect(firstError('server {\n    listen 99999;\n}\n').errors).toEqual([`nginx: [emerg] invalid port in "99999" of the "listen" directive in ${APP}:2`]);
    expect(firstError('server {\n    listen 127.0.0.1:80a;\n}\n').errors).toEqual([`nginx: [emerg] invalid port in "127.0.0.1:80a" of the "listen" directive in ${APP}:2`]);
    expect(firstError('server {\n    listen 8080 default-server;\n}\n').errors).toEqual([`nginx: [emerg] invalid parameter "default-server" in ${APP}:2`]);
  });

  it('root twice, root after alias', () => {
    expect(firstError('server {\n    listen 8080;\n    root /a;\n    root /b;\n}\n').errors).toEqual([`nginx: [emerg] "root" directive is duplicate in ${APP}:4`]);
    expect(firstError('server {\n    listen 8080;\n    location /x/ {\n        alias /a/;\n        root /b;\n    }\n}\n').errors)
      .toEqual([`nginx: [emerg] "root" directive is duplicate, "alias" directive was specified earlier in ${APP}:5`]);
  });

  it('duplicate location', () => {
    const r = firstError('server {\n    listen 8080;\n    location / {\n        root /a;\n    }\n    location / {\n        root /b;\n    }\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] duplicate location "/" in ${APP}:6`]);
  });

  it('server block given a name, wrong argument counts', () => {
    expect(firstError('server example.com {\n    listen 80;\n}\n').errors).toEqual([`nginx: [emerg] invalid number of arguments in "server" directive in ${APP}:1`]);
    expect(firstError('server {\n    listen 8080;\n    location / {\n        try_files $uri;\n    }\n}\n').errors).toEqual([`nginx: [emerg] invalid number of arguments in "try_files" directive in ${APP}:4`]);
  });

  it('flag values must be on or off', () => {
    expect(firstError('server {\n    listen 8080;\n    gzip yes;\n}\n').errors).toEqual([`nginx: [emerg] invalid value "yes" in "gzip" directive, it must be "on" or "off" in ${APP}:3`]);
  });

  it('listen ssl without a certificate, certificate file missing', () => {
    const noCert = firstError('server {\n    listen 443 ssl;\n    server_name example.com;\n}\n');
    expect(noCert.errors).toEqual([`nginx: [emerg] no "ssl_certificate" is defined for the "listen ... ssl" directive in ${APP}:1`]);
    const missing = firstError('server {\n    listen 443 ssl;\n    ssl_certificate /etc/letsencrypt/live/example.com/fullchain.pem;\n    ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;\n}\n');
    expect(missing.errors).toEqual(['nginx: [emerg] cannot load certificate "/etc/letsencrypt/live/example.com/fullchain.pem": BIO_new_file() failed (SSL: error:80000002:system library::No such file or directory:calling fopen(/etc/letsencrypt/live/example.com/fullchain.pem, r) error:10000080:BIO routines::no such file)']);
  });

  it('http2 is not a directive in nginx 1.24, the listen flag is', () => {
    expect(firstError('server {\n    listen 8080;\n    http2 on;\n}\n').errors).toEqual([`nginx: [emerg] unknown directive "http2" in ${APP}:3`]);
    const m = machine();
    m.fs.mkdir('/etc/ssl/lab', ROOT, { parents: true });
    m.fs.writeFile('/etc/ssl/lab/c.pem', '-----BEGIN CERTIFICATE-----\n', ROOT);
    m.fs.writeFile('/etc/ssl/lab/k.pem', '-----BEGIN PRIVATE KEY-----\n', ROOT);
    site(m, 'server {\n    listen 443 ssl http2;\n    ssl_certificate /etc/ssl/lab/c.pem;\n    ssl_certificate_key /etc/ssl/lab/k.pem;\n}\n');
    expect(load(m).errors).toEqual([]);
  });

  it('unknown variable (reported without a file:line, like nginx)', () => {
    const r = firstError('server {\n    listen 8080;\n    location / {\n        proxy_set_header Host $hots;\n        proxy_pass http://localhost:3000;\n    }\n}\n');
    expect(r.errors).toEqual(['nginx: [emerg] unknown "hots" variable']);
  });

  it('only the first error is reported', () => {
    const r = firstError('server {\n    listen 8080;\n    server_nam x;\n    foo bar;\n}\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] unknown directive "server_nam" in ${APP}:3`]);
  });

  it('nested location outside its parent', () => {
    const r = firstError('server {\n    listen 8080;\n    location /a/ {\n        location /b/ {\n        }\n    }\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] location "/b/" is outside location "/a/" in ${APP}:4`]);
  });

  it('upstream named in proxy_pass may be defined later in the config', () => {
    const r = firstError('server {\n    listen 8080;\n    location / { proxy_pass http://node_app; }\n}\nupstream node_app {\n    server localhost:3000;\n}\n');
    expect(r.errors).toEqual([]);
  });
});

describe('loadNginx: realistic course configs', () => {
  it('reverse proxy to a Node app with proxy_params', () => {
    const r = firstError(`server {
    listen 80;
    listen [::]:80;
    server_name app.example.com;

    location / {
        include proxy_params;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_pass http://127.0.0.1:3000;
    }
}

map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
`);
    expect(r.errors).toEqual([]);
    expect(r.files).toContain('/etc/nginx/proxy_params');
  });

  it('websocket config without the map: unknown variable', () => {
    const r = firstError('server {\n    listen 8080;\n    location / {\n        proxy_set_header Connection $connection_upgrade;\n        proxy_pass http://127.0.0.1:3000;\n    }\n}\n');
    expect(r.errors).toEqual(['nginx: [emerg] unknown "connection_upgrade" variable']);
  });

  it('PHP site with the fastcgi-php snippet; adding try_files again is a duplicate', () => {
    const ok = firstError('server {\n    listen 8080;\n    root /var/www/php;\n    index index.php;\n    location ~ \\.php$ {\n        include snippets/fastcgi-php.conf;\n        fastcgi_pass unix:/run/php/php8.3-fpm.sock;\n    }\n}\n');
    expect(ok.errors).toEqual([]);
    const dup = firstError('server {\n    listen 8080;\n    location ~ \\.php$ {\n        try_files $uri =404;\n        include snippets/fastcgi-php.conf;\n    }\n}\n');
    expect(dup.errors).toEqual(['nginx: [emerg] "try_files" directive is duplicate in /etc/nginx/snippets/fastcgi-php.conf:5']);
  });

  it('certbot-style https server plus the redirect server', () => {
    const m = machine();
    for (const f of ['fullchain.pem', 'privkey.pem']) {
      m.fs.mkdir('/etc/letsencrypt/live/example.com', ROOT, { parents: true });
      m.fs.writeFile(`/etc/letsencrypt/live/example.com/${f}`, '-----BEGIN-----\n', ROOT);
    }
    site(m, `server {
    server_name example.com www.example.com;
    root /var/www/app;

    listen [::]:443 ssl ipv6only=on; # managed by Certbot
    listen 443 ssl; # managed by Certbot
    ssl_certificate /etc/letsencrypt/live/example.com/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem; # managed by Certbot
}
server {
    if ($host = example.com) {
        return 301 https://$host$request_uri;
    } # managed by Certbot

    listen 80;
    server_name example.com www.example.com;
    return 404; # managed by Certbot
}
`);
    const r = load(m);
    expect(r.errors).toEqual([]);
    const [https, redirect] = r.servers.filter((s) => s.file === APP);
    expect(https.listen.map((l) => [l.port, l.ssl, l.ipv6])).toEqual([[443, true, true], [443, true, false]]);
    expect(redirect.ret).toEqual({ code: 404 });
  });

  it('upstream over a unix socket', () => {
    expect(firstError('upstream php {\n    server unix:/run/php/php8.3-fpm.sock;\n}\n').errors).toEqual([]);
  });

  it('a file that includes itself never throws', () => {
    const m = machine();
    m.fs.writeFile('/etc/nginx/conf.d/loop.conf', 'include conf.d/loop.conf;\n', ROOT);
    let r!: ReturnType<typeof loadNginx>;
    expect(() => { r = load(m); }).not.toThrow();
    expect(r.errors[0]).toBe('nginx: [emerg] open() "/etc/nginx/conf.d/loop.conf" failed (24: Too many open files) in /etc/nginx/conf.d/loop.conf:1');
  });

  it('a regular file where a directory should be, a directory as a site', () => {
    const m = machine();
    m.fs.mkdir('/etc/nginx/sites-enabled/oops', ROOT);
    expect(load(m).errors).toEqual(['nginx: [crit] pread() "/etc/nginx/sites-enabled/oops" failed (21: Is a directory)']);
  });

  it('a stray backup file in sites-enabled is loaded too', () => {
    const m = machine();
    m.fs.writeFile('/etc/nginx/sites-enabled/default.bak', m.fs.readFile('/etc/nginx/sites-available/default', ROOT), ROOT);
    expect(load(m).errors).toEqual(['nginx: [emerg] a duplicate default server for 0.0.0.0:80 in /etc/nginx/sites-enabled/default.bak:22']);
  });

  it('unclosed quote runs to the end of the file', () => {
    const r = firstError('server {\n    listen 8080;\n    return 200 "hello;\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] unexpected end of file, expecting ";" or "}" in ${APP}:5`]);
  });

  it('text right after a closing quote', () => {
    const r = firstError('server {\n    listen 8080;\n    add_header X-A "b"c;\n}\n');
    expect(r.errors).toEqual([`nginx: [emerg] unexpected "c" in ${APP}:3`]);
  });

  it('stray semicolon and stray {', () => {
    expect(firstError('server {\n    listen 8080;;\n}\n').errors).toEqual([`nginx: [emerg] unexpected ";" in ${APP}:2`]);
    expect(firstError('server {\n    listen 8080;\n    {\n}\n').errors).toEqual([`nginx: [emerg] unexpected "{" in ${APP}:3`]);
  });
});

describe('loadNginx: tokenizer and model', () => {
  it('quotes, escapes, comments, ${var}, modifiers, return, alias, index', () => {
    const r = firstError([
      'server { # comment with ; and { inside',
      '    listen 8080 default_server;',
      '    listen [::]:8080;',
      '    server_name "example.com" \'www.example.com\';',
      '    add_header X-Note "a;b {c}" always;',
      '    root html;',
      '    location = /health { return 200 "ok\\n"; }',
      '    location ~* \\.(png|jpg)$ { expires 30d; }',
      '    location ^~ /static/ { alias /srv/static/; index home.html; }',
      '    location /old { return 301 https://${host}$request_uri; }',
      '    location /go { return https://example.org; }',
      '    location @fallback { internal; }',
      '}',
      '',
    ].join('\n'));
    expect(r.errors).toEqual([]);
    const s = r.servers.find((x) => x.file === APP)!;
    expect(s.listen).toEqual([
      expect.objectContaining({ port: 8080, defaultServer: true, ipv6: false }),
      expect.objectContaining({ port: 8080, defaultServer: false, ipv6: true }),
    ]);
    expect(s.serverNames).toEqual(['example.com', 'www.example.com']);
    expect(s.root).toBe('/usr/share/nginx/html');
    const locs = s.locations;
    expect(locs[0]).toEqual(expect.objectContaining({ match: '/health', modifier: '=', ret: { code: 200, text: 'ok\n' } }));
    expect(locs[1]).toEqual(expect.objectContaining({ match: '\\.(png|jpg)$', modifier: '~*' }));
    expect(locs[2]).toEqual(expect.objectContaining({ match: '/static/', modifier: '^~', alias: '/srv/static/', index: ['home.html'] }));
    expect(locs[3].ret).toEqual({ code: 301, text: 'https://${host}$request_uri' });
    expect(locs[4].ret).toEqual({ code: 302, text: 'https://example.org' });
    expect(locs[5].match).toBe('@fallback');
  });

  it('a server without listen listens on *:80', () => {
    const m = machine();
    m.fs.unlink('/etc/nginx/sites-enabled/default', ROOT);
    site(m, 'server {\n    server_name example.com;\n    root /var/www/app;\n}\n');
    const r = load(m);
    expect(r.servers[0].listen).toEqual([expect.objectContaining({ port: 80, defaultServer: false, ipv6: false })]);
  });

  it('include is relative to /etc/nginx, globs are sorted, dotfiles are skipped', () => {
    const m = machine();
    m.fs.writeFile('/etc/nginx/conf.d/b.conf', 'server { listen 8002; }\n', ROOT);
    m.fs.writeFile('/etc/nginx/conf.d/a.conf', 'server { listen 8001; include snippets/x.conf; }\n', ROOT);
    m.fs.writeFile('/etc/nginx/conf.d/.hidden.conf', 'garbage here\n', ROOT);
    m.fs.writeFile('/etc/nginx/snippets/x.conf', 'add_header X-Lab 1;\n', ROOT);
    const r = load(m);
    expect(r.errors).toEqual([]);
    expect(r.servers.map((s) => s.listen[0].port)).toEqual([8001, 8002, 80]);
    expect(r.files).toEqual(expect.arrayContaining(['/etc/nginx/snippets/x.conf']));
    m.fs.writeFile('/etc/nginx/conf.d/a.conf', 'server { listen 8001; include snippets/nope.conf; }\n', ROOT);
    expect(load(m).errors).toEqual(['nginx: [emerg] open() "/etc/nginx/snippets/nope.conf" failed (2: No such file or directory) in /etc/nginx/conf.d/a.conf:1']);
  });

  it('nginx.conf deleted, emptied or garbled never throws', () => {
    const m = machine();
    m.fs.writeFile('/etc/nginx/nginx.conf', '', ROOT);
    expect(load(m).errors).toEqual(['nginx: [emerg] no "events" section in configuration']);
    m.fs.writeFile('/etc/nginx/nginx.conf', '\u0000\u0001ÿ{{{}}"\'\\', ROOT);
    expect(load(m).ok).toBe(false);
    m.fs.writeFile('/etc/nginx/nginx.conf', 'events {}\nhttp {\n', ROOT);
    expect(load(m).errors).toEqual(['nginx: [emerg] unexpected end of file, expecting "}" in /etc/nginx/nginx.conf:3']);
    m.fs.unlink('/etc/nginx/nginx.conf', ROOT);
    const r = load(m);
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual(['nginx: [emerg] open() "/etc/nginx/nginx.conf" failed (2: No such file or directory)']);
    m.fs.mkdir('/etc/nginx/nginx.conf', ROOT);
    expect(() => load(m)).not.toThrow();
    expect(load(m).ok).toBe(false);
  });

  it('a minimal config without http has no servers', () => {
    const m = machine();
    m.fs.writeFile('/etc/nginx/nginx.conf', 'events {}\n', ROOT);
    const r = load(m);
    expect(r.ok).toBe(true);
    expect(r.servers).toEqual([]);
  });
});

describe('nginx command', () => {
  async function withNginx(o: { user?: string } = {}) {
    const l = await lab(o);
    l.m.installPackage('nginx');
    return l;
  }

  it('nginx -t on the stock config', async () => {
    const { run } = await withNginx();
    expect(await run('nginx -t')).toEqual({ out: OK, exit: 0 });
  });

  it('nginx -t with a broken site', async () => {
    const { run, m } = await withNginx();
    site(m, 'server {\n    listen 80;\n    server_nam example.com;\n}\n');
    expect(await run('nginx -t')).toEqual({ out: `nginx: [emerg] unknown directive "server_nam" in ${APP}:3\n${FAILED}`, exit: 1 });
  });

  it('nginx -t prints warnings before the success lines', async () => {
    const { run, m } = await withNginx();
    site(m, 'server {\n    listen 80;\n    server_name _;\n}\n');
    expect((await run('nginx -t')).out).toBe(`nginx: [warn] conflicting server name "_" on 0.0.0.0:80, ignored\n${OK}`);
  });

  it('nginx -t as a normal user: the real permission errors', async () => {
    const { run } = await withNginx({ user: 'deploy' });
    const r = await run('nginx -t');
    expect(r.exit).toBe(1);
    const lines = r.out.split('\n');
    expect(lines[0]).toBe('nginx: [alert] could not open error log file: open() "/var/log/nginx/error.log" failed (13: Permission denied)');
    expect(lines[1]).toMatch(/^2026\/11\/30 10:00:\d\d \[warn\] (\d+)#\1: the "user" directive makes sense only if the master process runs with super-user privileges, ignored in \/etc\/nginx\/nginx.conf:1$/);
    expect(lines[2]).toBe('nginx: the configuration file /etc/nginx/nginx.conf syntax is ok');
    expect(lines[3]).toMatch(/^2026\/11\/30 10:00:\d\d \[emerg\] (\d+)#\1: open\(\) "\/run\/nginx.pid" failed \(13: Permission denied\)$/);
    expect(lines[4]).toBe('nginx: configuration file /etc/nginx/nginx.conf test failed');
    expect(lines.length).toBe(6);
  });

  it('nginx -t with nginx.conf deleted', async () => {
    const { run, m } = await withNginx();
    m.fs.unlink('/etc/nginx/nginx.conf', ROOT);
    expect(await run('nginx -t')).toEqual({ out: `nginx: [emerg] open() "/etc/nginx/nginx.conf" failed (2: No such file or directory)\n${FAILED}`, exit: 1 });
    const r = await run('systemctl restart nginx');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('Job for nginx.service failed');
  });

  it('nginx -v, -V, -h, bad options', async () => {
    const { run } = await withNginx();
    expect(await run('nginx -v')).toEqual({ out: 'nginx version: nginx/1.24.0 (Ubuntu)\n', exit: 0 });
    const V = await run('nginx -V');
    expect(V.out.split('\n').slice(0, 3)).toEqual(['nginx version: nginx/1.24.0 (Ubuntu)', 'built with OpenSSL 3.0.13 30 Jan 2024', 'TLS SNI support enabled']);
    expect(V.out).toContain('configure arguments: --with-cc-opt=');
    expect((await run('nginx -h')).out).toContain('Usage: nginx [-?hvVtTq] [-s signal] [-p prefix]\n');
    expect(await run('nginx -x')).toEqual({ out: 'nginx: invalid option: "x"\n', exit: 1 });
    expect(await run('nginx test')).toEqual({ out: 'nginx: invalid option: "test"\n', exit: 1 });
    expect(await run('nginx -s restart')).toEqual({ out: 'nginx: invalid option: "-s restart"\n', exit: 1 });
    expect(await run('nginx -s')).toEqual({ out: 'nginx: option "-s" requires parameter\n', exit: 1 });
    expect(await run('nginx -v | wc -c')).toEqual({ out: 'nginx version: nginx/1.24.0 (Ubuntu)\n0\n', exit: 0 });
  });

  it('nginx -T dumps every file after the test lines', async () => {
    const { run } = await withNginx();
    const r = await run('nginx -T');
    expect(r.exit).toBe(0);
    expect(r.out.startsWith(OK + '# configuration file /etc/nginx/nginx.conf:\nuser www-data;\n')).toBe(true);
    expect(r.out).toContain('\n# configuration file /etc/nginx/mime.types:\n\ntypes {\n');
    expect(r.out).toContain('# configuration file /etc/nginx/sites-enabled/default:\n');
    expect((await run('nginx -T | grep "^# configuration" | wc -l')).out).toBe(OK + '3\n');
  });

  it('edits are not served until reload; nginx -s reload loads them', async () => {
    const { run, m } = await withNginx();
    expect(nginxSites(m).map((s) => s.listen[0].port)).toEqual([80]);
    site(m, 'server {\n    listen 8080;\n    root /var/www/app;\n}\n');
    expect(nginxSites(m).map((s) => s.listen[0].port)).toEqual([80]);
    expect(await run('nginx -s reload')).toEqual({ out: '', exit: 0 });
    expect(nginxSites(m).map((s) => s.listen[0].port)).toEqual([8080, 80]);
    expect(m.s.listeners.filter((l) => l.owner === 'nginx').map((l) => l.port).sort()).toEqual([80, 8080]);
    expect(m.s.services.nginx.loadedConfigHash).toBe(loadNginx(m.fs).hash);
  });

  it('systemctl reload with a broken config keeps the old config running', async () => {
    const { run, m } = await withNginx();
    const before = m.s.services.nginx.loadedConfigHash;
    site(m, 'server {\n    listen 8080;\n    root /var/www/app\n}\n');
    const r = await run('systemctl reload nginx');
    expect(r.exit).toBe(1);
    expect(r.out).toBe('Job for nginx.service failed because the control process exited with error code.\nSee "systemctl status nginx.service" and "journalctl -xeu nginx.service" for details.\n');
    expect(m.s.services.nginx.active).toBe(true);
    expect(m.s.services.nginx.loadedConfigHash).toBe(before);
    expect(nginxSites(m).map((s) => s.listen[0].port)).toEqual([80]);
    const j = await run('journalctl -u nginx --no-pager -n 3');
    expect(j.out).toMatch(/nginx\[\d+\]: nginx: \[emerg\] unexpected "}" in \/etc\/nginx\/sites-enabled\/app:4\n/);
    expect(j.out).not.toContain('test failed'); // ExecReload runs `nginx -s reload`, not `nginx -t`
    expect((await run('nginx -s reload')).out).toBe(`nginx: [emerg] unexpected "}" in ${APP}:4\n`);
  });

  it('restart with a broken config fails and frees the ports', async () => {
    const { run, m } = await withNginx();
    expect(m.s.listeners).toEqual(expect.arrayContaining([{ port: 80, owner: 'nginx' }]));
    site(m, 'server {\n    listen 80 default_server;\n}\n');
    expect((await run('systemctl restart nginx')).exit).toBe(1);
    expect(m.s.services.nginx.active).toBe(false);
    expect(m.s.listeners.some((l) => l.owner === 'nginx')).toBe(false);
    expect(nginxSites(m)).toEqual([]);
    const st = await run('systemctl status nginx --no-pager');
    expect(st.out).toContain('a duplicate default server for 0.0.0.0:80 in /etc/nginx/sites-enabled/default:22');
  });

  it('stop/start keeps listeners in step', async () => {
    const { run, m } = await withNginx();
    await run('systemctl stop nginx');
    expect(m.s.listeners.some((l) => l.owner === 'nginx')).toBe(false);
    await run('systemctl start nginx');
    expect(m.s.listeners.filter((l) => l.owner === 'nginx')).toEqual([{ port: 80, owner: 'nginx' }]);
  });

  it('nginx -s when nginx is not running: pid file missing, then empty after nginx -t', async () => {
    const { run } = await withNginx();
    await run('systemctl stop nginx');
    expect(await run('nginx -s reload')).toEqual({ out: 'nginx: [error] open() "/run/nginx.pid" failed (2: No such file or directory)\n', exit: 1 });
    await run('nginx -t');
    expect(await run('nginx -s reload')).toEqual({ out: 'nginx: [error] invalid PID number "" in "/run/nginx.pid"\n', exit: 1 });
  });

  it('nginx -s stop stops the service; bare nginx starts it; running twice cannot bind', async () => {
    const { run, m } = await withNginx();
    const bind = await run('nginx');
    expect(bind.exit).toBe(1);
    expect(bind.out).toBe(
      'nginx: [emerg] bind() to 0.0.0.0:80 failed (98: Address already in use)\nnginx: [emerg] bind() to [::]:80 failed (98: Address already in use)\n'.repeat(5)
      + 'nginx: [emerg] still could not bind()\n',
    );
    expect(await run('nginx -s stop')).toEqual({ out: '', exit: 0 });
    expect(m.s.services.nginx.active).toBe(false);
    expect(m.fs.exists('/run/nginx.pid')).toBe(false);
    expect(await run('nginx')).toEqual({ out: '', exit: 0 });
    expect(m.s.services.nginx.active).toBe(true);
    expect(m.fs.readFile('/run/nginx.pid', ROOT)).toMatch(/^\d+\n$/);
  });

  it('loaded config survives serialize/load and reboot', async () => {
    const { run, m } = await withNginx();
    site(m, 'server {\n    listen 8080;\n}\n');
    await run('nginx -s reload');
    const m2 = Machine.load(m.serialize(), () => m.now());
    m2.fs.writeFile('/etc/nginx/sites-available/app', 'server {\n    listen 9090;\n}\n', ROOT);
    expect(nginxSites(m2).map((s) => s.listen[0].port)).toEqual([8080, 80]);
    rebootMachine(m2);
    expect(nginxSites(m2).map((s) => s.listen[0].port)).toEqual([9090, 80]);
  });

  it('not installed: the hint', async () => {
    const { run } = await lab();
    expect((await run('nginx -t')).exit).toBe(127);
  });
});

describe('fix round 1', () => {
  const BIND = 'nginx: [emerg] bind() to 0.0.0.0:80 failed (98: Address already in use)\nnginx: [emerg] bind() to [::]:80 failed (98: Address already in use)\n';
  const JOB = 'Job for nginx.service failed because the control process exited with error code.\nSee "systemctl status nginx.service" and "journalctl -xeu nginx.service" for details.\n';
  async function withNginx(o: { user?: string } = {}) {
    const l = await lab(o);
    l.m.installPackage('nginx');
    return l;
  }

  it('systemctl restart/start fail when another program holds the port', async () => {
    const { run, m } = await withNginx();
    m.s.listeners.push({ port: 80, owner: 'docker:web' });
    expect(await run('systemctl restart nginx')).toEqual({ out: JOB, exit: 1 });
    expect(m.s.services.nginx.active).toBe(false);
    expect(nginxSites(m)).toEqual([]);
    const j = (await run('journalctl -u nginx --no-pager')).out;
    expect(j.match(/nginx\[\d+\]: nginx: \[emerg\] bind\(\) to 0\.0\.0\.0:80 failed \(98: Address already in use\)/g)).toHaveLength(5);
    expect(j).toMatch(/nginx\[\d+\]: nginx: \[emerg\] still could not bind\(\)\n/);
    expect(j).not.toContain('test failed');
    expect(await run('systemctl start nginx')).toEqual({ out: JOB, exit: 1 });
    m.s.listeners = m.s.listeners.filter((l) => l.owner !== 'docker:web');
    expect((await run('systemctl start nginx')).exit).toBe(0);
  });

  it('reload is not affected by other listeners', async () => {
    const { run, m } = await withNginx();
    m.s.listeners.push({ port: 8080, owner: 'docker:web' });
    site(m, 'server {\n    listen 8081;\n}\n');
    expect((await run('systemctl reload nginx')).exit).toBe(0);
    expect(nginxSites(m).map((s) => s.listen[0].port)).toEqual([8081, 80]);
  });

  it('bare nginx when another program holds the port', async () => {
    const { run, m } = await withNginx();
    await run('systemctl stop nginx');
    m.s.listeners.push({ port: 80, owner: 'docker:web' });
    expect(await run('nginx')).toEqual({ out: BIND.repeat(5) + 'nginx: [emerg] still could not bind()\n', exit: 1 });
    expect(m.s.services.nginx.active).toBe(false);
  });

  it('reload with warnings logs them before Reloaded', async () => {
    const { run, m } = await withNginx();
    site(m, 'server {\n    listen 80;\n    server_name _;\n}\n');
    expect((await run('systemctl reload nginx')).exit).toBe(0);
    const j = (await run('journalctl -u nginx --no-pager -n 3')).out;
    expect(j).toMatch(/Reloading nginx\.service.*\n.*nginx\[\d+\]: nginx: \[warn\] conflicting server name "_" on 0\.0\.0\.0:80, ignored\n.*Reloaded nginx\.service/);
  });

  it('non-root nginx -t with a parse error', async () => {
    const { run, m } = await withNginx({ user: 'deploy' });
    site(m, 'server {\n    listen 80;\n    server_nam x;\n}\n');
    const r = await run('nginx -t');
    expect(r.exit).toBe(1);
    const lines = r.out.split('\n');
    expect(lines[0]).toBe('nginx: [alert] could not open error log file: open() "/var/log/nginx/error.log" failed (13: Permission denied)');
    expect(lines[1]).toMatch(/\[warn\] (\d+)#\1: the "user" directive/);
    expect(lines[2]).toMatch(new RegExp(`^2026/11/30 10:00:\\d\\d \\[emerg\\] (\\d+)#\\1: unknown directive "server_nam" in ${APP}:3$`));
    expect(lines[3]).toBe('nginx: configuration file /etc/nginx/nginx.conf test failed');
    expect(lines.length).toBe(5);
  });

  it('non-root: certificate in a directory nginx cannot read', async () => {
    const { run, m } = await withNginx({ user: 'deploy' });
    m.fs.mkdir('/etc/lab-certs', ROOT, { mode: 0o700 });
    m.fs.writeFile('/etc/lab-certs/c.pem', 'x\n', ROOT);
    m.fs.writeFile('/etc/lab-certs/k.pem', 'x\n', ROOT);
    site(m, 'server {\n    listen 443 ssl;\n    ssl_certificate /etc/lab-certs/c.pem;\n    ssl_certificate_key /etc/lab-certs/k.pem;\n}\n');
    expect((await run('nginx -t')).out).toContain('[emerg] ' );
    expect((await run('nginx -t')).out).toMatch(/: cannot load certificate "\/etc\/lab-certs\/c\.pem": BIO_new_file\(\) failed \(SSL: error:8000000D:system library::Permission denied:calling fopen\(\/etc\/lab-certs\/c\.pem, r\) error:10080002:BIO routines::system lib\)\n/);
  });

  it('variables are case-insensitive', () => {
    expect(firstError('server {\n    listen 8080;\n    location / {\n        proxy_set_header Host $Host;\n        proxy_pass http://127.0.0.1:3000;\n    }\n}\n').errors).toEqual([]);
  });

  it('a duplicate flag is reported before its value', () => {
    expect(firstError('server {\n    listen 8080;\n    gzip on;\n    gzip yes;\n}\n').errors).toEqual([`nginx: [emerg] "gzip" directive is duplicate in ${APP}:4`]);
  });

  it('more directives; an upstream without servers', () => {
    const r = firstError(`proxy_cache_path /var/cache/nginx keys_zone=c:10m;
server {
    listen 8080;
    connection_pool_size 512;
    request_pool_size 4k;
    client_body_in_single_buffer on;
    location / {
        proxy_limit_rate 100k;
        proxy_cache_background_update on;
        proxy_cache_lock_age 5s;
        proxy_cache_convert_head off;
        proxy_ssl_ciphers HIGH;
        proxy_store_access user:rw group:rw;
        proxy_ssl_conf_command Options PrioritizeChaCha;
        fastcgi_cache_lock on;
        fastcgi_cache_methods GET HEAD;
        proxy_pass http://127.0.0.1:3000;
    }
}
`);
    expect(r.errors).toEqual([]);
    expect(firstError('upstream backend {\n    least_conn;\n}\n').errors).toEqual([`nginx: [emerg] no servers are inside upstream in ${APP}:3`]);
  });
});
