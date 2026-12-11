// Regressions from the final Batch 2 branch review.
import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { fetchSamples, NODE_URL } from '../helpers/samples';
import { Machine } from '../../src/lab/core/machine';
import { serializeForStorage } from '../../src/lab/sync/scrub';

type L = Awaited<ReturnType<typeof lab>>;

async function withClone(): Promise<L> {
  const l = await lab();
  l.m.fetchRepo = fetchSamples;
  l.m.installPackage('git');
  l.m.installPackage('docker.io');
  expect((await l.run(`git clone ${NODE_URL}`)).exit).toBe(0);
  return l;
}

/** The saved copy keeps the clone: its repo entry is there and hydrating it brings the files back. */
async function expectCloneSurvives(json: string, now: () => number): Promise<void> {
  const saved = JSON.parse(json) as { repos: { path: string }[] };
  expect(saved.repos.map((r) => r.path)).toEqual(['/root/lab-node-sample']);
  const m2 = Machine.load(json, now);
  expect(await m2.hydrateRepos(fetchSamples)).toEqual([]);
  expect(m2.fs.readFile('/root/lab-node-sample/package.json', { uid: 0, gid: 0, groups: [0] })).toContain('"name"');
}

describe('saving while inside a container keeps the clones', () => {
  it('docker exec -it web bash, then save', async () => {
    const l = await withClone();
    expect((await l.run('docker run -d --name web nginx')).exit).toBe(0);
    await l.run('docker exec -it web bash');
    expect(l.m.fs).not.toBe(l.m.hostFs);
    const json = serializeForStorage(l.m);
    expect(l.m.fs).not.toBe(l.m.hostFs); // still in the container afterwards
    await expectCloneSurvives(json, () => l.m.now());
  });

  it('docker run -it shell, then save', async () => {
    const l = await withClone();
    await l.run('docker run -it --name box ubuntu bash');
    expect(l.m.fs).not.toBe(l.m.hostFs);
    await expectCloneSurvives(serializeForStorage(l.m), () => l.m.now());
  });

  it('save from inside a docker exec -it db psql REPL', async () => {
    const l = await withClone();
    expect((await l.run('docker run -d --name db -e POSTGRES_PASSWORD=pw postgres:16')).exit).toBe(0);
    let json = '';
    const read = l.tty.readLine.bind(l.tty);
    l.tty.readLine = async (prompt, opts) => {
      if (!json && /=# $/.test(prompt)) json = serializeForStorage(l.m);
      return read(prompt, opts);
    };
    await l.run('docker exec -it db psql -U postgres', ['\\q']);
    expect(json).not.toBe('');
    await expectCloneSurvives(json, () => l.m.now());
  });
});

describe('secret-named variables are not saved', () => {
  it('DB_PASS / *_PASS exported values are dropped from the saved env', () => {
    const m = Machine.fresh();
    m.s.session.env = { DB_PASS: 'Leak1', REDIS_PASS: 'Leak2', DB_HOST: 'localhost' };
    const out = serializeForStorage(m);
    expect(out).not.toContain('Leak');
    expect(out).toContain('DB_HOST');
  });
});

describe('container environment after a reload', () => {
  it('only secret-named values are scrubbed: docker restart still serves on the -e PORT', async () => {
    const l = await withClone();
    await l.run('cd lab-node-sample');
    expect((await l.run('docker build -t app .')).exit).toBe(0);
    expect((await l.run('docker run -d --name web -e PORT=8080 -e DB_PASSWORD=Leak1 -e DATABASE_URL=postgres://u:Leak2@db/app -p 8080:8080 app')).exit).toBe(0);
    expect((await l.run('curl -s localhost:8080')).exit).toBe(0);
    const json = serializeForStorage(l.m);
    expect(json).not.toContain('Leak');
    const env = (JSON.parse(json) as { docker: { containers: { env: Record<string, string> }[] } }).docker.containers[0].env;
    expect(env).toEqual({ PORT: '8080', DB_PASSWORD: '[secret]', DATABASE_URL: 'postgres://[secret]@db/app' });
    const l2 = await lab({ load: json, at: l.m.now() });
    expect(await l2.m.hydrateRepos(fetchSamples)).toEqual([]); // as a store load would
    expect((await l2.run('docker restart web')).exit).toBe(0);
    const r = await l2.run('curl -s localhost:8080');
    expect(r.exit).toBe(0);
    expect(r.out).not.toBe('');
  });

  it("'[secret]' counts as unset for every database variable of a reloaded container", async () => {
    const l = await withClone();
    await l.run('docker run -d --name db -e POSTGRES_USER=app -e POSTGRES_DB=shop -e POSTGRES_PASSWORD=pw postgres:16');
    const m2 = Machine.load(serializeForStorage(l.m), () => l.m.now());
    m2.s.docker.containers[0].env = { POSTGRES_USER: '[secret]', POSTGRES_DB: '[secret]', POSTGRES_PASSWORD: '[secret]' };
    delete m2.s.dbs.boxes; // an older save: the database is re-seeded from the environment
    const l2 = await lab({ load: m2.serialize(), at: l.m.now() });
    const r = await l2.run('docker exec -it db psql -U postgres', ['\\du', '\\q']);
    expect(r.out).toContain('postgres');
    expect(r.out).not.toContain('[secret]');
  });
});

describe('http events stay small in the save', () => {
  const ROOT = { uid: 0, gid: 0, groups: [0] };
  async function nginx(): Promise<L> {
    const l = await lab();
    l.m.installPackage('nginx');
    return l;
  }

  it('500 curls of a 5 KB page keep the saved events small', async () => {
    const l = await nginx();
    l.m.fs.writeFile('/var/www/html/index.html', `<html><body>${'x'.repeat(5000)}</body></html>\n`, ROOT);
    for (let i = 0; i < 500; i++) await l.run('curl -s localhost');
    const events = (JSON.parse(serializeForStorage(l.m)) as { events: { t: string; body?: string }[] }).events;
    const http = events.filter((e) => e.t === 'http');
    expect(http.length).toBe(250); // every curl also leaves a cmd event: 500 events in all
    for (const e of http) expect(e.body!.length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(events).length).toBeLessThan(200_000);
  });

  it('the default page is recognised at emit time, even past the stored prefix', async () => {
    const l = await nginx();
    l.m.fs.writeFile('/var/www/html/index.html', `<html>${' '.repeat(1000)}<h1>Welcome to nginx!</h1></html>\n`, ROOT);
    await l.run('curl -s localhost');
    const e = l.m.s.events.filter((x) => x.t === 'http').pop()!;
    expect(e).toMatchObject({ defaultPage: true });
    l.m.fs.writeFile('/var/www/html/index.html', '<h1>my site</h1>\n', ROOT);
    await l.run('curl -s localhost');
    expect(l.m.s.events.filter((x) => x.t === 'http').pop()).toMatchObject({ defaultPage: false });
  });
});

describe('pm2 apps run as the user who started them', () => {
  it('ps shows deploy; deploy can kill its own app and pm2 restarts it', async () => {
    const l = await lab();
    l.m.installPackage('nodejs');
    l.m.installPackage('npm');
    await l.run('npm install -g pm2');
    await l.run('useradd -m -s /bin/bash deploy');
    await l.run('su - deploy');
    await l.run("printf 'require(\"http\").createServer((q, s) => s.end(\"ok\")).listen(3000);\\n' > server.js");
    expect((await l.run('pm2 start server.js --name api')).exit).toBe(0);
    const ps = (await l.run('ps aux')).out.split('\n');
    const row = ps.find((x) => x.includes('/home/deploy/server.js'));
    expect(row).toBeDefined();
    expect(row!.trim().split(/\s+/)[0]).toBe('deploy');
    const daemon = ps.find((x) => x.includes('God Daemon'))!;
    expect(daemon.trim().split(/\s+/)[0]).toBe('deploy');
    expect(daemon).toContain('/home/deploy/.pm2');
    const pid = row!.trim().split(/\s+/)[1];
    const k = await l.run(`kill ${pid}`);
    expect(k).toEqual({ out: '', exit: 0 });
    expect(l.m.s.pm2.find((a) => a.name === 'api')).toMatchObject({ status: 'online', restarts: 1 });
  });
});

describe('REPL log rows', () => {
  it('carry the user and cwd of the shell the client runs in', async () => {
    const l = await lab();
    l.m.installPackage('redis-server');
    await l.run('useradd -m -s /bin/bash deploy');
    await l.run('su - deploy');
    await l.run('cd /tmp');
    await l.run('redis-cli', ['SET k v', 'exit']);
    const row = l.log.find((e) => e.line.startsWith('redis-cli> SET'));
    expect(row?.who).toEqual({ user: 'deploy', cwd: '/tmp' });
  });
});
