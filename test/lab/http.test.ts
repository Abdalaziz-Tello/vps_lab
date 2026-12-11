import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { request, registerResponder } from '../../src/lab/sim/http';
import type { Machine } from '../../src/lab/core/machine';
import { procTable } from '../../src/lab/commands/procs';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const page = (code: string) =>
  `<html>\r\n<head><title>${code}</title></head>\r\n<body>\r\n<center><h1>${code}</h1></center>\r\n<hr><center>nginx/1.24.0 (Ubuntu)</center>\r\n</body>\r\n</html>\r\n`;
const REFUSED = "curl: (7) Failed to connect to localhost port 80 after 0 ms: Couldn't connect to server\n";

async function withNginx(o: { user?: string } = {}) {
  const l = await lab(o);
  l.m.installPackage('nginx');
  return l;
}

/** Replaces the default site with `text` (sites-available/app + symlink), like the course does. */
function onlySite(m: Machine, text: string): void {
  m.fs.unlink('/etc/nginx/sites-enabled/default', ROOT);
  m.fs.writeFile('/etc/nginx/sites-available/app', text, ROOT);
  m.fs.symlink('/etc/nginx/sites-available/app', '/etc/nginx/sites-enabled/app', ROOT);
}
const httpEvents = (m: Machine) => m.s.events.filter((e) => e.t === 'http');
const log = (m: Machine, f: 'access' | 'error') => m.fs.readFile(`/var/log/nginx/${f}.log`, ROOT);

describe('brief cases', () => {
  it('curl -s localhost on a fresh nginx shows the welcome page and emits an http event', async () => {
    const { run, m } = await withNginx();
    const r = await run('curl -s localhost');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('<title>Welcome to nginx!</title>');
    expect(r.out).toBe(m.fs.readFile('/var/www/html/index.nginx-debian.html', ROOT));
    const ev = httpEvents(m).pop()!;
    expect(ev).toMatchObject({ t: 'http', url: 'http://localhost/', status: 200, via: 'nginx' });
    expect((ev as { body: string }).body).toContain('Welcome to nginx!');
  });

  it('systemctl stop nginx → connection refused (exit 7)', async () => {
    const { run } = await withNginx();
    await run('systemctl stop nginx');
    expect(await run('curl localhost')).toEqual({ out: REFUSED, exit: 7 });
  });

  it('a site root without an index file → 403 page and the error log line', async () => {
    const { run, m } = await withNginx();
    m.fs.mkdir('/var/www/app', ROOT, { parents: true });
    onlySite(m, 'server {\n    listen 80;\n    root /var/www/app;\n    index index.html;\n    location / {\n        try_files $uri $uri/ =404;\n    }\n}\n');
    await run('systemctl reload nginx');
    const r = await run('curl -s localhost');
    expect(r.out).toBe(page('403 Forbidden'));
    expect(log(m, 'error')).toMatch(/^2026\/11\/30 10:\d\d:\d\d \[error\] \d+#\d+: \*\d+ directory index of "\/var\/www\/app\/" is forbidden, client: 127\.0\.0\.1, server: , request: "GET \/ HTTP\/1\.1", host: "localhost"\n$/m);
  });

  it('proxy_pass to a port nobody listens on → 502 page and connect() failed in error.log', async () => {
    const { run, m } = await withNginx();
    onlySite(m, 'server {\n    listen 80;\n    server_name _;\n    location / {\n        proxy_pass http://127.0.0.1:3000;\n    }\n}\n');
    await run('systemctl reload nginx');
    const r = await run('curl -s localhost');
    expect(r.out).toBe(page('502 Bad Gateway'));
    expect(r.out).toContain('<center>nginx/1.24.0 (Ubuntu)</center>');
    expect(log(m, 'error')).toContain('[error] ');
    expect(log(m, 'error')).toContain('connect() failed (111: Connection refused) while connecting to upstream, client: 127.0.0.1, server: _, request: "GET / HTTP/1.1", upstream: "http://127.0.0.1:3000/", host: "localhost"\n');
  });

  it('config edited but not reloaded → still the old site', async () => {
    const { run, m } = await withNginx();
    m.fs.mkdir('/var/www/app', ROOT, { parents: true });
    m.fs.writeFile('/var/www/app/index.html', '<h1>my app</h1>\n', ROOT);
    onlySite(m, 'server {\n    listen 80 default_server;\n    root /var/www/app;\n}\n');
    expect((await run('curl -s localhost')).out).toContain('Welcome to nginx!');
    await run('systemctl reload nginx');
    expect((await run('curl -s localhost')).out).toBe('<h1>my app</h1>\n');
  });

  it('curl -I: status line and nginx headers', async () => {
    const { run } = await withNginx();
    const r = await run('curl -I localhost');
    const lines = r.out.split('\r\n');
    expect(lines[0]).toBe('HTTP/1.1 200 OK');
    expect(lines).toEqual([
      'HTTP/1.1 200 OK',
      'Server: nginx/1.24.0 (Ubuntu)',
      expect.stringMatching(/^Date: Mon, 30 Nov 2026 10:\d\d:\d\d GMT$/),
      'Content-Type: text/html',
      'Content-Length: 615',
      expect.stringMatching(/^Last-Modified: Mon, 30 Nov 2026 10:00:\d\d GMT$/),
      'Connection: keep-alive',
      expect.stringMatching(/^ETag: "[0-9a-f]+-267"$/),
      'Accept-Ranges: bytes',
      '',
      '',
    ]);
  });

  it('ping localhost streams until Ctrl+C, then prints statistics', async () => {
    const { run } = await lab();
    const r = await run('ping localhost', [], { ctrlCAfterYields: 3 });
    expect(r.out).toMatch(/^PING localhost \(127\.0\.0\.1\) 56\(84\) bytes of data\.\n64 bytes from localhost \(127\.0\.0\.1\): icmp_seq=1 ttl=64 time=0\.\d{3} ms\n/);
    expect(r.out).toContain('icmp_seq=3 ');
    expect(r.out).not.toContain('icmp_seq=4 ');
    expect(r.out).toContain('--- localhost ping statistics ---\n3 packets transmitted, 3 received, 0% packet loss, time 2003ms\n');
    expect(r.out).toMatch(/rtt min\/avg\/max\/mdev = 0\.\d{3}\/0\.\d{3}\/0\.\d{3}\/0\.\d{3} ms\n$/);
  });
});

describe('request(): nginx request processing on the loaded config', () => {
  async function serve(conf: string, files: Record<string, string> = {}) {
    const l = await withNginx();
    for (const [p, data] of Object.entries(files)) {
      l.m.fs.mkdir(p.slice(0, p.lastIndexOf('/')), ROOT, { parents: true });
      l.m.fs.writeFile(p, data, ROOT);
    }
    onlySite(l.m, conf);
    const r = await l.run('systemctl reload nginx');
    expect(r.exit).toBe(0);
    return l;
  }
  const ok = (r: ReturnType<typeof request>) => {
    if ('error' in r) throw new Error(r.text);
    return r;
  };

  it('picks the server by Host header; unknown hosts go to the default server', async () => {
    const { m } = await serve(
      'server {\n listen 80;\n server_name a.test;\n return 200 "A\\n";\n}\nserver {\n listen 80 default_server;\n server_name _;\n return 200 "default\\n";\n}\nserver {\n listen 80;\n server_name *.b.test;\n return 200 "wild\\n";\n}\nserver {\n listen 80;\n server_name ~^api\\d+\\.c\\.test$;\n return 200 "regex\\n";\n}\n',
    );
    expect(ok(request(m, 'http://localhost/', { headers: { Host: 'a.test' } })).body).toBe('A\n');
    expect(ok(request(m, 'http://localhost/')).body).toBe('default\n');
    expect(ok(request(m, 'http://localhost/', { headers: { Host: 'x.b.test' } })).body).toBe('wild\n');
    expect(ok(request(m, 'http://localhost/', { headers: { Host: 'api7.c.test' } })).body).toBe('regex\n');
    // server_name of the loaded config resolves to this server
    expect(ok(request(m, 'http://a.test/')).body).toBe('A\n');
    // the public IP is local too (ufw does not apply)
    expect(ok(request(m, 'http://203.0.113.10/')).body).toBe('default\n');
  });

  it('location priority: = exact, ^~, regex in order, longest prefix', async () => {
    const { m } = await serve(
      'server {\n listen 80;\n location = /x { return 200 "exact\\n"; }\n location / { return 200 "root\\n"; }\n location /img/ { return 200 "prefix img\\n"; }\n location ^~ /static/ { return 200 "static\\n"; }\n location ~ \\.png$ { return 200 "png\\n"; }\n location ~* \\.PNG$ { return 200 "PNG-ci\\n"; }\n}\n',
    );
    const b = (p: string) => ok(request(m, `http://localhost${p}`)).body;
    expect(b('/x')).toBe('exact\n');
    expect(b('/x/y')).toBe('root\n');
    expect(b('/img/a.png')).toBe('png\n');
    expect(b('/img/a.jpg')).toBe('prefix img\n');
    expect(b('/static/a.png')).toBe('static\n');
    expect(b('/a.PnG')).toBe('PNG-ci\n');
  });

  it('static files: missing → 404 with log line, MIME types, alias, index internal redirect', async () => {
    const { m } = await serve(
      'server {\n listen 80;\n root /srv/site;\n index index.html;\n location /assets/ { alias /srv/files/; }\n}\n',
      { '/srv/site/index.html': 'home\n', '/srv/site/sub/index.html': 'sub\n', '/srv/site/app.js': 'x()\n', '/srv/files/logo.svg': '<svg/>' },
    );
    const home = ok(request(m, 'http://localhost/'));
    expect(home.status).toBe(200);
    expect(home.body).toBe('home\n');
    expect(ok(request(m, 'http://localhost/app.js')).headers['Content-Type']).toBe('application/javascript');
    expect(ok(request(m, 'http://localhost/assets/logo.svg')).body).toBe('<svg/>');
    expect(ok(request(m, 'http://localhost/sub/')).body).toBe('sub\n');
    const dir = ok(request(m, 'http://localhost/sub'));
    expect(dir.status).toBe(301);
    expect(dir.headers.Location).toBe('http://localhost/sub/');
    expect(dir.body).toBe(page('301 Moved Permanently'));
    const miss = ok(request(m, 'http://localhost/nope.html'));
    expect(miss.status).toBe(404);
    expect(miss.body).toBe(page('404 Not Found'));
    expect(log(m, 'error')).toContain('[error] ');
    expect(log(m, 'error')).toContain('open() "/srv/site/nope.html" failed (2: No such file or directory), client: 127.0.0.1, server: , request: "GET /nope.html HTTP/1.1", host: "localhost"\n');
  });

  it('www-data must traverse every directory: index → 403 "is forbidden", try_files → crit stat() and =404', async () => {
    const { m } = await serve('server {\n listen 80;\n root /home/deploy/site;\n index index.html;\n}\n', { '/home/deploy/site/index.html': 'hi\n' });
    m.fs.chmod('/home/deploy', 0o750, ROOT);
    const r = ok(request(m, 'http://localhost/'));
    expect(r.status).toBe(403);
    expect(r.body).toBe(page('403 Forbidden'));
    expect(log(m, 'error')).toContain('[error] ');
    expect(log(m, 'error')).toContain('"/home/deploy/site/index.html" is forbidden (13: Permission denied), client: 127.0.0.1');
    m.fs.chmod('/home/deploy', 0o755, ROOT);
    expect(ok(request(m, 'http://localhost/')).status).toBe(200);
    m.fs.chmod('/home/deploy/site/index.html', 0o600, ROOT);
    expect(ok(request(m, 'http://localhost/index.html')).status).toBe(403);
    expect(log(m, 'error')).toContain('open() "/home/deploy/site/index.html" failed (13: Permission denied)');

    const l2 = await serve('server {\n listen 80;\n root /home/deploy/site;\n location / { try_files $uri $uri/ =404; }\n}\n', { '/home/deploy/site/index.html': 'hi\n' });
    l2.m.fs.chmod('/home/deploy', 0o750, ROOT);
    expect(ok(request(l2.m, 'http://localhost/')).status).toBe(404);
    expect(log(l2.m, 'error')).toContain('[crit] ');
    expect(log(l2.m, 'error')).toContain('stat() "/home/deploy/site/" failed (13: Permission denied), client: 127.0.0.1');
  });

  it('try_files falls back to /index.html (SPA) and to a named location', async () => {
    const { m } = await serve(
      'server {\n listen 80;\n root /srv/spa;\n location / { try_files $uri $uri/ /index.html; }\n location /api/ { try_files $uri @backend; }\n location @backend { return 200 "named\\n"; }\n}\n',
      { '/srv/spa/index.html': 'spa\n' },
    );
    expect(ok(request(m, 'http://localhost/some/route')).body).toBe('spa\n');
    expect(ok(request(m, 'http://localhost/api/x')).body).toBe('named\n');
  });

  it('return with redirects, rewrite last/permanent, error_page and autoindex', async () => {
    const { m } = await serve(
      'server {\n listen 80;\n root /srv/w;\n error_page 404 /404.html;\n location = /old { return 301 /new; }\n location /go { return https://example.com/; }\n location /r/ { rewrite ^/r/(.*)$ /files/$1 last; }\n location /p/ { rewrite ^/p/(.*)$ /files/$1 permanent; }\n location /files/ { autoindex on; }\n}\n',
      { '/srv/w/404.html': 'custom 404\n', '/srv/w/files/a.txt': 'A\n' },
    );
    const old = ok(request(m, 'http://localhost/old'));
    expect(old.status).toBe(301);
    expect(old.headers.Location).toBe('http://localhost/new');
    const go = ok(request(m, 'http://localhost/go'));
    expect(go.status).toBe(302);
    expect(go.headers.Location).toBe('https://example.com/');
    expect(ok(request(m, 'http://localhost/r/a.txt')).body).toBe('A\n');
    const p = ok(request(m, 'http://localhost/p/a.txt'));
    expect(p.status).toBe(301);
    expect(p.headers.Location).toBe('http://localhost/files/a.txt');
    const nf = ok(request(m, 'http://localhost/zzz'));
    expect(nf.status).toBe(404);
    expect(nf.body).toBe('custom 404\n');
    const idx = ok(request(m, 'http://localhost/files/'));
    expect(idx.status).toBe(200);
    expect(idx.body).toMatch(/^<html>\r\n<head><title>Index of \/files\/<\/title><\/head>\r\n<body>\r\n<h1>Index of \/files\/<\/h1><hr><pre><a href="\.\.\/">\.\.\/<\/a>\r\n<a href="a\.txt">a\.txt<\/a> +30-Nov-2026 10:00 +2\r\n<\/pre><hr><\/body>\r\n<\/html>\r\n$/);
  });

  it('proxy_pass reaches a registered responder; via nginx with nginx Server header', async () => {
    const { m } = await serve('upstream app {\n server 127.0.0.1:3000;\n}\nserver {\n listen 80;\n location / { proxy_pass http://app; }\n location /api/ { proxy_pass http://localhost:3000/v1/; }\n}\n');
    const off = registerResponder('test-node', (req) => ({ status: 200, headers: { 'Content-Type': 'text/plain', 'X-Powered-By': 'Express' }, body: `hello ${req.path}\n` }));
    try {
      m.s.listeners.push({ port: 3000, owner: 'test-node' });
      const r = ok(request(m, 'http://localhost/x?y=1'));
      expect(r.body).toBe('hello /x?y=1\n');
      expect(r.via).toBe('nginx');
      expect(r.headers.Server).toBe('nginx/1.24.0 (Ubuntu)');
      expect(r.headers['X-Powered-By']).toBe('Express');
      expect(ok(request(m, 'http://localhost/api/users')).body).toBe('hello /v1/users\n');
      const direct = ok(request(m, 'http://localhost:3000/'));
      expect(direct.via).toBe('direct');
      expect(direct.body).toBe('hello /\n');
    } finally { off(); }
  });

  it('access.log gets combined-format lines', async () => {
    const { run, m } = await withNginx();
    await run('curl -s localhost/missing');
    await run('curl -s localhost');
    const lines = log(m, 'access').trim().split('\n');
    expect(lines[0]).toMatch(/^127\.0\.0\.1 - - \[30\/Nov\/2026:10:\d\d:\d\d \+0000\] "GET \/missing HTTP\/1\.1" 404 162 "-" "curl\/8\.5\.0"$/);
    expect(lines[1]).toMatch(/"GET \/ HTTP\/1\.1" 200 615 "-" "curl\/8\.5\.0"$/);
  });

  it('nothing on the port → refused; https without a TLS listener → refused on 443', async () => {
    const { m } = await lab();
    expect(request(m, 'http://localhost/')).toMatchObject({ error: 'refused' });
    const r2 = await withNginx();
    expect(request(r2.m, 'https://localhost/')).toMatchObject({ error: 'refused' });
    expect((await r2.run('curl https://localhost')).out).toBe("curl: (7) Failed to connect to localhost port 443 after 0 ms: Couldn't connect to server\n");
  });

  it('kill of the nginx master stops serving', async () => {
    const { run, m } = await withNginx();
    const pid = procTable(m).find((p) => p.cmd.startsWith('nginx: master'))!.pid;
    await run(`kill ${pid}`);
    expect(request(m, 'http://localhost/')).toMatchObject({ error: 'refused' });
  });
});

describe('curl options', () => {
  it('curl with no arguments, unknown options, no URL', async () => {
    const { run } = await lab();
    expect(await run('curl')).toEqual({ out: "curl: try 'curl --help' or 'curl --manual' for more information\n", exit: 2 });
    expect(await run('curl --bogus x')).toEqual({ out: "curl: option --bogus: is unknown\ncurl: try 'curl --help' or 'curl --manual' for more information\n", exit: 2 });
    expect(await run('curl -s')).toEqual({ out: "curl: no URL specified!\ncurl: try 'curl --help' or 'curl --manual' for more information\n", exit: 2 });
  });

  it('-f on 404: exit 22 with the message (hidden by -s, shown again by -S)', async () => {
    const { run } = await withNginx();
    expect(await run('curl -f localhost/nope')).toEqual({ out: 'curl: (22) The requested URL returned error: 404\n', exit: 22 });
    expect(await run('curl -fs localhost/nope')).toEqual({ out: '', exit: 22 });
    expect(await run('curl -fsS localhost/nope')).toEqual({ out: 'curl: (22) The requested URL returned error: 404\n', exit: 22 });
    expect((await run('curl -s localhost/nope')).out).toBe(page('404 Not Found'));
  });

  it('-i, -v, -o, -O, -w and the progress meter when stdout is not a terminal', async () => {
    const { run, m } = await withNginx();
    const i = await run('curl -si localhost');
    expect(i.out.startsWith('HTTP/1.1 200 OK\r\nServer: nginx/1.24.0 (Ubuntu)\r\n')).toBe(true);
    expect(i.out).toContain('\r\n\r\n<!DOCTYPE html>');
    const v = await run('curl -v localhost');
    expect(v.out).toContain('*   Trying 127.0.0.1:80...\n* Connected to localhost (127.0.0.1) port 80\n> GET / HTTP/1.1\n> Host: localhost\n> User-Agent: curl/8.5.0\n> Accept: */*\n> \n< HTTP/1.1 200 OK\n< Server: nginx/1.24.0 (Ubuntu)\n');
    expect(v.out).toContain('* Connection #0 to host localhost left intact\n');
    const o = await run('curl -o page.html localhost');
    expect(o.out).toBe('  % Total    % Received % Xferd  Average Speed   Time    Time     Time  Current\n                                 Dload  Upload   Total   Spent    Left  Speed\n100   615  100   615    0     0   600k      0 --:--:-- --:--:-- --:--:--  600k\n');
    expect(m.fs.readFile('/root/page.html', ROOT)).toContain('Welcome to nginx!');
    expect((await run('curl -s localhost | grep -c title')).out).toBe('1\n');
    const piped = await run('curl localhost | head -1');
    expect(piped.out).toContain('  % Total    % Received');
    expect(piped.out).toContain('<!DOCTYPE html>\n');
    expect((await run('curl -sO localhost/index.nginx-debian.html')).exit).toBe(0);
    expect(m.fs.exists('/root/index.nginx-debian.html')).toBe(true);
    expect((await run('curl -s -o /dev/null -w "%{http_code}\\n" localhost')).out).toBe('200\n');
  });

  it('-L follows redirects; -X/-d/-H reach the responder', async () => {
    const { run, m } = await withNginx();
    m.fs.mkdir('/var/www/html/docs', ROOT);
    m.fs.writeFile('/var/www/html/docs/index.html', 'docs\n', ROOT);
    const r = await run('curl -s localhost/docs');
    expect(r.out).toBe(page('301 Moved Permanently'));
    expect((await run('curl -sL localhost/docs')).out).toBe('docs\n');
    const seen: { method: string; body?: string; headers: Record<string, string> }[] = [];
    const off = registerResponder('api-test', (req) => { seen.push(req); return { status: 201, headers: { 'Content-Type': 'application/json' }, body: '{"ok":true}' }; });
    try {
      m.s.listeners.push({ port: 4000, owner: 'api-test' });
      const p = await run(`curl -s -X POST -H 'Content-Type: application/json' -d '{"a":1}' localhost:4000/items`);
      expect(p.out).toBe('{"ok":true}');
      expect(seen[0]).toMatchObject({ method: 'POST', body: '{"a":1}' });
      expect(seen[0].headers['Content-Type']).toBe('application/json');
      await run('curl -s -d x=1 localhost:4000/');
      expect(seen[1].method).toBe('POST');
    } finally { off(); }
  });

  it('-o into a directory the user cannot write', async () => {
    const { run } = await withNginx({ user: 'deploy' });
    // -s hides the warning and the error (-S brings the error back)
    expect(await run('curl -s -o /etc/x localhost')).toEqual({ out: '', exit: 23 });
    expect(await run('curl -sS -o /etc/x localhost')).toEqual({ out: 'curl: (23) Failure writing output to destination\n', exit: 23 });
    const r = await run('curl -o /etc/x localhost');
    expect(r.exit).toBe(23);
    expect(r.out).toContain('Warning: Failed to open the file /etc/x: Permission denied\ncurl: (23) Failure writing output to destination\n');
  });
});

describe('external hosts', () => {
  it('known sites answer; others have no internet', async () => {
    const { run, m } = await lab();
    expect((await run('curl -s ifconfig.me')).out).toBe('203.0.113.10');
    expect((await run('curl -s icanhazip.com')).out).toBe('203.0.113.10\n');
    expect((await run('curl -s https://example.com')).out).toContain('<title>Example Domain</title>');
    expect(httpEvents(m).pop()).toMatchObject({ url: 'https://example.com/', status: 200, via: 'direct' });
    expect(await run('curl -s https://foo.invalid-site.org/x')).toEqual({ out: '', exit: 6 });
    expect(await run('curl https://foo.invalid-site.org/x')).toEqual({ out: '[lab] this lab has no internet access beyond a few known sites\ncurl: (6) Could not resolve host: foo.invalid-site.org\n', exit: 6 });
    expect(await run('curl -fsSL https://raw.githubusercontent.com/a/b/main/x.sh')).toEqual({ out: '[lab] raw.githubusercontent.com is not available in this lab yet\n', exit: 6 });
  });

  it('NodeSource: curl | sudo -E bash - configures the repository', async () => {
    const { run, m } = await lab();
    const r = await run('curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Repository configured successfully.');
    expect(m.fs.readFile('/etc/apt/sources.list.d/nodesource.sources', ROOT)).toContain('node_22.x');
    const r20 = await run('curl -fsSL https://deb.nodesource.com/setup_20.x | bash -');
    expect(r20.exit).toBe(0);
    expect(m.fs.readFile('/etc/apt/sources.list.d/nodesource.sources', ROOT)).toContain('node_20.x');
    // saved first, run later
    await run('curl -fsSL https://deb.nodesource.com/setup_lts.x -o nodesource_setup.sh');
    expect(m.fs.readFile('/root/nodesource_setup.sh', ROOT)).toMatch(/^#!\/bin\/bash/);
    expect((await run('bash nodesource_setup.sh')).out).toContain('Repository configured successfully.');
    expect(m.fs.readFile('/etc/apt/sources.list.d/nodesource.sources', ROOT)).toContain('node_22.x');
  });

  it('NodeSource script as a normal user fails at apt-get update', async () => {
    const { run, m } = await lab({ user: 'deploy' });
    const r = await run('curl -fsSL https://deb.nodesource.com/setup_22.x | bash -');
    expect(r.out).toContain(' - Installing pre-requisites\n');
    expect(r.out).toContain("E: Could not open lock file /var/lib/apt/lists/lock - open (13: Permission denied)");
    expect(r.out).toContain(" - Error: Failed to run 'apt-get update' (Exit Code: 0)\n");
    expect(m.fs.exists('/etc/apt/sources.list.d/nodesource.sources')).toBe(false);
  });

  it('get.docker.com: download then sudo sh get-docker.sh', async () => {
    const { run, m } = await lab();
    const r = await run('curl -fsSL https://get.docker.com -o get-docker.sh && sudo sh get-docker.sh');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('# Executing docker install script');
    expect(m.s.packages['docker-ce']).toBeTruthy();
  });

  it('progress meter goes to stderr when piping into bash', async () => {
    const { run } = await lab();
    const r = await run('curl https://deb.nodesource.com/setup_22.x | bash');
    expect(r.out.startsWith('  % Total    % Received % Xferd  Average Speed')).toBe(true);
    expect(r.out).toContain('Repository configured successfully.');
  });
});

describe('wget', () => {
  it('saves index.html, then index.html.1', async () => {
    const { run, m } = await withNginx();
    const r = await run('wget localhost');
    expect(r.exit).toBe(0);
    expect(r.out).toMatch(/^--2026-11-30 10:\d\d:\d\d--  http:\/\/localhost\/\nResolving localhost \(localhost\)\.\.\. 127\.0\.0\.1\nConnecting to localhost \(localhost\)\|127\.0\.0\.1\|:80\.\.\. connected\.\nHTTP request sent, awaiting response\.\.\. 200 OK\nLength: 615 \[text\/html\]\nSaving to: ‘index\.html’\n\n/);
    expect(r.out).toMatch(/ - ‘index\.html’ saved \[615\/615\]\n\n$/);
    expect(m.fs.readFile('/root/index.html', ROOT)).toContain('Welcome to nginx!');
    expect((await run('wget localhost')).out).toContain('‘index.html.1’ saved [615/615]');
    expect((await run('wget -qO- localhost')).out).toContain('Welcome to nginx!');
    expect(httpEvents(m).length).toBe(3);
  });

  it('errors: 404 and refused', async () => {
    const { run } = await withNginx();
    const nf = await run('wget localhost/nope');
    expect(nf.exit).toBe(8);
    expect(nf.out).toMatch(/HTTP request sent, awaiting response\.\.\. 404 Not Found\n2026-11-30 10:\d\d:\d\d ERROR 404: Not Found\.\n\n$/);
    await run('systemctl stop nginx');
    const rf = await run('wget localhost');
    expect(rf.exit).toBe(4);
    expect(rf.out).toContain('Connecting to localhost (localhost)|127.0.0.1|:80... failed: Connection refused.\n');
  });
});

describe('ping, ip, ss, netstat, hostname', () => {
  it('ping -c 2 and errors', async () => {
    const { run } = await lab();
    const r = await run('ping -c 2 127.0.0.1');
    expect(r.exit).toBe(0);
    expect(r.out).toMatch(/^PING 127\.0\.0\.1 \(127\.0\.0\.1\) 56\(84\) bytes of data\.\n64 bytes from 127\.0\.0\.1: icmp_seq=1 ttl=64 time=0\.\d{3} ms\n64 bytes from 127\.0\.0\.1: icmp_seq=2 ttl=64 time=0\.\d{3} ms\n\n--- 127\.0\.0\.1 ping statistics ---\n2 packets transmitted, 2 received, 0% packet loss, time 1001ms\nrtt /);
    expect(await run('ping')).toEqual({ out: 'ping: usage error: Destination address required\n', exit: 2 });
    const nx = await run('ping -c 1 nosuch.example.zzz');
    expect(nx.out).toContain('ping: nosuch.example.zzz: Temporary failure in name resolution\n');
    expect(nx.exit).toBe(2);
  });

  it('ip a / ip r / hostname -I', async () => {
    const { run } = await lab();
    const a = (await run('ip a')).out;
    expect(a).toContain('1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN group default qlen 1000\n    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00\n    inet 127.0.0.1/8 scope host lo\n');
    expect(a).toContain('2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500');
    expect(a).toContain('    inet 203.0.113.10/24 ');
    expect((await run('ip addr show eth0')).out).not.toContain('lo:');
    expect((await run('ip r')).out).toBe('default via 203.0.113.1 dev eth0 proto static \n203.0.113.0/24 dev eth0 proto kernel scope link src 203.0.113.10 \n');
    expect((await run('ip foo')).out).toBe('Object "foo" is unknown, try "ip help".\n');
    expect((await run('hostname -I')).out).toBe('203.0.113.10 \n');
  });

  it('ss -tlnp shows processes only to root', async () => {
    const l = await withNginx();
    const root = (await l.run('ss -tlnp')).out;
    expect(root.split('\n')[0]).toBe('State  Recv-Q Send-Q Local Address:Port  Peer Address:PortProcess');
    expect(root).toMatch(/LISTEN 0 +511 +0\.0\.0\.0:80 +0\.0\.0\.0:\* +users:\(\("nginx",pid=\d+,fd=\d+\),\("nginx",pid=\d+,fd=\d+\)\)/);
    expect(root).toMatch(/LISTEN 0 +4096 +\*:22 +\*:\* +users:\(\("sshd",pid=612,fd=3\),\("systemd",pid=1,fd=\d+\)\)/);
    expect(root).toMatch(/\[::\]:80 +\[::\]:\*/);
    const u = await withNginx({ user: 'deploy' });
    const user = (await u.run('ss -tlnp')).out;
    expect(user).toMatch(/0\.0\.0\.0:80 +0\.0\.0\.0:\* *\n/);
    expect(user).not.toContain('users:(');
    expect((await l.run('ss -tln')).out).not.toContain('users:(');
    expect((await l.run('ss -tulpn')).out.split('\n')[0]).toMatch(/^Netid State +Recv-Q Send-Q/);
    await l.run('systemctl stop nginx');
    expect((await l.run('ss -tlnp')).out).not.toContain(':80 ');
  });

  it('netstat and ifconfig need net-tools', async () => {
    const { run, m } = await lab();
    const r = await run('netstat -tlnp');
    expect(r.exit).toBe(127);
    expect(r.out).toContain("Command 'netstat' not found, but can be installed with:");
    expect(r.out).toContain('apt install net-tools');
    m.installPackage('net-tools');
    const n = await run('netstat -tlnp');
    expect(n.out).toContain('Active Internet connections (only servers)\nProto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name');
    expect((await run('ifconfig')).out).toContain('eth0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500\n        inet 203.0.113.10  netmask 255.255.255.0  broadcast 203.0.113.255\n');
  });
});

describe('more edges', () => {
  it('sshd on 22 is not HTTP; postgres-like listeners give an empty reply', async () => {
    const { run, m } = await lab();
    expect(await run('curl localhost:22')).toEqual({ out: 'curl: (1) Received HTTP/0.9 when not allowed\n', exit: 1 });
    m.s.listeners.push({ port: 5432, owner: 'postgresql' });
    expect(await run('curl localhost:5432')).toEqual({ out: 'curl: (52) Empty reply from server\n', exit: 52 });
  });

  it('return 200 "text" uses default_type (application/octet-stream on Ubuntu)', async () => {
    const { run, m } = await withNginx();
    onlySite(m, 'server {\n listen 80;\n location / { return 200 "ok\\n"; }\n}\n');
    await run('systemctl reload nginx');
    const r = request(m, 'http://localhost/');
    expect(r).toMatchObject({ status: 200, body: 'ok\n' });
    expect((r as { headers: Record<string, string> }).headers['Content-Type']).toBe('application/octet-stream');
  });

  it('HEAD events carry no body; dig/nslookup canned answers', async () => {
    const { run, m } = await withNginx();
    await run('curl -sI localhost');
    expect(httpEvents(m).pop()).toMatchObject({ status: 200, body: '' });
    m.installPackage('bind9-dnsutils');
    expect((await run('dig +short example.com')).out).toBe('93.184.215.14\n');
    expect((await run('nslookup localhost')).out).toContain('Address: 127.0.0.1\n');
  });

  it('a script saved from get.docker.com runs as ./file too', async () => {
    const { run, m } = await lab();
    await run('curl -fsSL https://get.docker.com -o get-docker.sh');
    await run('chmod +x get-docker.sh');
    expect((await run('./get-docker.sh')).exit).toBe(0);
    expect(m.s.packages['docker-ce']).toBeTruthy();
  });
});

describe('fix round 1', () => {
  it('sh get-docker.sh --dry-run prints the steps and changes nothing', async () => {
    const { run, m } = await lab();
    await run('curl -fsSL https://get.docker.com -o get-docker.sh');
    const r = await run('sh get-docker.sh --dry-run');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('# Executing docker install script, commit: ');
    expect(r.out).toContain('\napt-get -qq update >/dev/null\nDEBIAN_FRONTEND=noninteractive apt-get -y -qq install ca-certificates curl >/dev/null\n');
    expect(r.out).not.toContain('+ sh -c');
    expect(m.s.packages['docker-ce']).toBeUndefined();
    expect(m.fs.exists('/etc/apt/sources.list.d/docker.list')).toBe(false);
  });

  it('-o /dev/null and wget -O /dev/null discard; /dev/stdout prints', async () => {
    const { run, m } = await withNginx();
    expect((await run("curl -s -o /dev/null -w '%{http_code}' localhost")).out).toBe('200');
    expect((await run('wget -q -O /dev/null localhost')).exit).toBe(0);
    const n = m.fs.stat('/dev/null', ROOT);
    expect(n.kind === 'file' ? n.data : 'x').toBe('');
    expect((await run('curl -s -o /dev/stdout localhost')).out).toContain('Welcome to nginx!');
  });

  it('index "is not found" log has no trailing slash; unknown methods → 405 before the file', async () => {
    const { run, m } = await withNginx();
    onlySite(m, 'server {\n listen 80;\n root /var/www/none;\n}\n');
    await run('systemctl reload nginx');
    expect(request(m, 'http://localhost/')).toMatchObject({ status: 404 });
    expect(log(m, 'error')).toContain('"/var/www/none" is not found (2: No such file or directory)');
    expect(request(m, 'http://localhost/missing', { method: 'PUT' })).toMatchObject({ status: 405 });
    expect(log(m, 'error')).not.toContain('/var/www/none/missing');
  });

  it('prefix location auto-redirect wins over a regex; return 444 closes the connection', async () => {
    const { run, m } = await withNginx();
    onlySite(m, 'server {\n listen 80;\n location /app/ { proxy_pass http://127.0.0.1:3000/; }\n location ~ ^/app { return 200 "regex\\n"; }\n location /drop { return 444; }\n}\n');
    await run('systemctl reload nginx');
    const r = request(m, 'http://localhost/app');
    expect(r).toMatchObject({ status: 301 });
    expect((r as { headers: Record<string, string> }).headers.Location).toBe('http://localhost/app/');
    expect(await run('curl localhost/drop')).toEqual({ out: 'curl: (52) Empty reply from server\n', exit: 52 });
  });

  it('curl omits an explicit default port from Host', async () => {
    const { run } = await withNginx();
    expect((await run('curl -sv localhost:80')).out).toContain('> Host: localhost\n');
  });

  it('wget -q hides resolve and write errors', async () => {
    const { run } = await withNginx({ user: 'deploy' });
    expect(await run('wget -q http://nosuchhost/')).toEqual({ out: '', exit: 4 });
    expect(await run('wget -q -O /etc/x localhost')).toEqual({ out: '', exit: 3 });
  });

  it('get-docker as a non-sudoer: sudo says not in the sudoers file', async () => {
    const l = await lab();
    await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    await l.run('curl -fsSL https://get.docker.com -o /tmp/get-docker.sh');
    await l.run('su - deploy');
    const r = await l.run('sh /tmp/get-docker.sh', ['pw']);
    expect(r.out).toContain('deploy is not in the sudoers file.');
    expect(r.exit).toBe(1);
    expect(l.m.s.packages['docker-ce']).toBeUndefined();
  });

  it('bash/sh stdin: < /dev/null and an empty pipe run nothing; terminal bash opens a shell', async () => {
    const { run, sh } = await lab();
    const depth = () => (sh as unknown as { frames: unknown[] }).frames.length;
    const d0 = depth();
    expect(await run('bash < /dev/null')).toEqual({ out: '', exit: 0 });
    expect(depth()).toBe(d0);
    expect(await run('true | bash')).toEqual({ out: '', exit: 0 });
    expect(await run("printf '' | sh")).toEqual({ out: '', exit: 0 });
    expect(depth()).toBe(d0);
    await run('bash');
    expect(depth()).toBe(d0 + 1);
  });

  it('dig banner matches the installed bind9-dnsutils version', async () => {
    const { run, m } = await lab();
    m.installPackage('bind9-dnsutils');
    expect((await run('dig example.com')).out).toContain('; <<>> DiG 9.18.28-0ubuntu0.24.04.1-Ubuntu <<>> example.com\n');
  });
});

describe('log rotation (bounded logs)', () => {
  it('5000 curls keep access.log within 64 KB, whole lines, and the state well under 1 MB', async () => {
    const { run, m } = await withNginx();
    for (let i = 0; i < 5000; i++) await run('curl -s localhost/p' + i);
    const text = log(m, 'access');
    expect(text.length).toBeLessThanOrEqual(64 * 1024);
    expect(text.endsWith('\n')).toBe(true);
    expect(text).toContain('/p4999 ');
    expect(text.split('\n')[0]).toMatch(/^127\.0\.0\.1 /); // cut at a line boundary
    expect(m.serialize().length).toBeLessThan(600_000);
  }, 30_000); // ~1-2 s alone, more on a loaded machine: the 5 s default made it flaky
  it('a failed-login flood keeps auth.log within 64 KB', async () => {
    const { m } = await withNginx();
    const { authLog } = await import('../../src/lab/commands/ssh');
    for (let i = 0; i < 3000; i++) authLog(m, 100 + i, `Failed password for invalid user x${i} from 203.0.113.9 port 4000 ssh2`);
    const t = m.fs.readFile('/var/log/auth.log', ROOT);
    expect(t.length).toBeLessThanOrEqual(64 * 1024);
    expect(t).toContain('x2999 ');
  });
});
