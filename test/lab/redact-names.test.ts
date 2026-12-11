// R30: secret-looking variable names, one rule for typed lines (redact.ts) and saved environments (scrub.ts).
import { describe, it, expect } from 'vitest';
import '../../src/lab/commands/index';
import { Machine } from '../../src/lab/core/machine';
import { redactSecrets, isSecretName } from '../../src/lab/sync/redact';
import { serializeForStorage } from '../../src/lab/sync/scrub';
import { lab } from '../helpers/lab';

const SECRET_NAMES = [
  'PASSWORD', 'DB_PASSWORD', 'PGPASSWORD', 'MYSQL_ROOT_PASSWD', 'GPG_PASSPHRASE', 'PASS', 'DBPASS', 'PGPASS', 'DB_PASS',
  'PASS_FILE_KEY', 'PASS_DB', 'MYSQL_PWD', 'ADMIN_PWD', 'JWT_SECRET', 'SECRET', 'GITHUB_TOKEN', 'API_KEY', 'APIKEY',
  'STRIPE_APIKEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'PRIVATE_KEY', 'SSH_PRIVATE_KEY', 'APP_KEY', 'ENCRYPTION_KEY',
  'AUTH', 'REDIS_AUTH', 'AUTH_TOKEN', 'BASIC_AUTH', 'CREDENTIAL', 'GOOGLE_CREDENTIALS', 'db_password', 'redis_auth',
];
const PLAIN_NAMES = [
  'BYPASS', 'COMPASS', 'SURPASS', 'BYPASS_CACHE', 'PORT', 'NODE_ENV', 'AUTHOR', 'AUTHORS', 'OAUTH_CALLBACK_URL', 'NEXTAUTH_URL',
  'PWD', 'OLDPWD', 'HOME', 'PATH', 'USER', 'EDITOR', 'DATABASE_HOST', 'KEYBOARD', 'KEY_ID', 'MONKEY', 'PASSENGER', 'PASSPORT_URL',
];

describe('isSecretName', () => {
  it.each(SECRET_NAMES)('%s is secret', (n) => expect(isSecretName(n)).toBe(true));
  it.each(PLAIN_NAMES)('%s is not', (n) => expect(isSecretName(n)).toBe(false));
});

describe('typed lines: NAME=value under a secret name', () => {
  const red = (line: string) => redactSecrets(line);
  it.each([
    ['export GITHUB_TOKEN=ghp_abc123', 'export GITHUB_TOKEN=[secret]', 'ghp_abc123'],
    ['export DBPASS=hunter2', 'export DBPASS=[secret]', 'hunter2'],
    ['PGPASS=pw1 psql -h db', 'PGPASS=[secret] psql -h db', 'pw1'],
    ['JWT_SECRET="s e c" node server.js', 'JWT_SECRET="[secret]" node server.js', 's e c'],
    ['docker run -d -e REDIS_AUTH=r3dis redis', 'docker run -d -e REDIS_AUTH=[secret] redis', 'r3dis'],
    ['docker run --env API_KEY=k-123 app', 'docker run --env API_KEY=[secret] app', 'k-123'],
    ["docker run -e 'AUTH_TOKEN=t0k' app", "docker run -e 'AUTH_TOKEN=[secret]' app", 't0k'],
    ['export AWS_SECRET_ACCESS_KEY=AbC/123', 'export AWS_SECRET_ACCESS_KEY=[secret]', 'AbC/123'],
    ['export PASS=x1', 'export PASS=[secret]', 'x1'],
    ['export APP_KEY=base64:xyz', 'export APP_KEY=[secret]', 'base64:xyz'],
    ['export GOOGLE_CREDENTIALS=c1', 'export GOOGLE_CREDENTIALS=[secret]', 'c1'],
    ['export ADMIN_PWD=a1', 'export ADMIN_PWD=[secret]', 'a1'],
    ['export GPG_PASSPHRASE=long-one', 'export GPG_PASSPHRASE=[secret]', 'long-one'],
  ])('%s', (line, out, secret) => expect(red(line)).toEqual({ line: out, secrets: [secret] }));

  it('two secrets in one line come back in order; plain names next to them stay', () => {
    expect(red('PORT=3000 DB_PASS=a NODE_ENV=production API_TOKEN=b node app.js')).toEqual({
      line: 'PORT=3000 DB_PASS=[secret] NODE_ENV=production API_TOKEN=[secret] node app.js', secrets: ['a', 'b'],
    });
  });
  it.each([
    'export BYPASS=1', 'PORT=3000 node server.js', 'export NODE_ENV=production', 'export AUTHOR=x', 'export COMPASS=north',
    'docker run -e PORT=8080 -e NODE_ENV=production app', 'export OAUTH_CALLBACK_URL=https://x.test/cb', 'export DB_PASS=$DB_PASS',
    'echo PWD=/root', 'export KEYBOARD=us',
  ])('stays: %s', (line) => expect(red(line)).toEqual({ line, secrets: [] }));
  it('a plain variable whose quoted value holds a secret assignment still has it redacted', () => {
    expect(red('CMD="DB_PASSWORD=pw node app"')).toEqual({ line: 'CMD="DB_PASSWORD=[secret] node app"', secrets: ['pw'] });
  });
});

describe('saved state: secret-named environment values are scrubbed', () => {
  it('session env, container env, pm2 env and image env', () => {
    const m = Machine.fresh(() => 1);
    m.s.session.env = { DBPASS: 'Leak1', REDIS_AUTH: 'Leak2', PORT: '3000', NODE_ENV: 'production', BYPASS: '1', AUTHOR: 'x', PWD: '/root' };
    m.s.docker.containers.push({
      id: 'c1', name: 'web', image: 'app', status: 'running', ports: [], createdAt: 1, logs: [],
      env: { API_TOKEN: 'Leak3', STRIPE_APIKEY: 'Leak4', PORT: '8080', AUTHOR: 'me' },
    });
    m.s.docker.images.push({ repo: 'app', tag: 'latest', id: 'i1', size: '1MB', env: { APP_KEY: 'Leak5', NODE_ENV: 'production' } });
    m.s.pm2.push({ name: 'a', script: 'a.js', cwd: '/srv', port: 3000, status: 'online', restarts: 0, env: { PGPASS: 'Leak6', PORT: '3000' } });
    const out = serializeForStorage(m);
    expect(out).not.toContain('Leak');
    const s = JSON.parse(out);
    expect(s.session.env).toEqual({ PORT: '3000', NODE_ENV: 'production', BYPASS: '1', AUTHOR: 'x', PWD: '/root' });
    expect(s.docker.containers[0].env).toEqual({ API_TOKEN: '[secret]', STRIPE_APIKEY: '[secret]', PORT: '8080', AUTHOR: 'me' });
    expect(s.docker.images.at(-1).env).toEqual({ APP_KEY: '[secret]', NODE_ENV: 'production' });
    expect(s.pm2[0].env).toEqual({ PGPASS: '[secret]', PORT: '3000' });
    expect(m.s.session.env.DBPASS).toBe('Leak1'); // memory keeps them
  });

  it('compose environment: values under secret names never reach the saved state', async () => {
    const l = await lab();
    l.m.installPackage('docker-ce');
    l.m.installPackage('docker-compose-plugin');
    const ROOT = { uid: 0, gid: 0, groups: [0] };
    l.m.fs.mkdir('/srv/app', ROOT, { parents: true });
    l.m.fs.writeFile('/srv/app/compose.yaml', [
      'services:', '  cache:', '    image: redis:7', '    environment:', '      REDIS_AUTH: Leak7', '      SESSION_TOKEN: Leak8',
      '      PORT: "6379"', '      AUTHOR: team', '',
    ].join('\n'), ROOT);
    await l.run('cd /srv/app');
    expect((await l.run('docker compose up -d')).exit).toBe(0);
    const out = serializeForStorage(l.m);
    // the compose file itself is the student's own file; only the container environment is checked here
    const s = JSON.parse(out);
    const env = s.docker.containers.find((c: { composeService?: string }) => c.composeService === 'cache').env;
    expect(env).toMatchObject({ REDIS_AUTH: '[secret]', SESSION_TOKEN: '[secret]', PORT: '6379', AUTHOR: 'team' });
    expect(JSON.stringify(s.docker.containers)).not.toContain('Leak');
  });
});
