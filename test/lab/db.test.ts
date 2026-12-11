import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { Machine } from '../../src/lab/core/machine';
import { serializeForStorage } from '../../src/lab/sync/scrub';
import { redactSecrets } from '../../src/lab/sync/redact';

async function withDb(pkgs: string[], user?: string) {
  const l = await lab(user ? { user } : {});
  for (const p of pkgs) l.m.installPackage(p);
  return l;
}

describe('postgres', () => {
  it('psql as a user without a role fails like peer auth', async () => {
    const { run } = await withDb(['postgresql'], 'deploy');
    const r = await run('psql');
    expect(r.exit).toBe(2);
    expect(r.out).toBe('psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: FATAL:  role "deploy" does not exist\n');
  });
  it('service stopped: no socket', async () => {
    const { run } = await withDb(['postgresql']);
    await run('systemctl stop postgresql');
    const r = await run('psql');
    expect(r.exit).toBe(2);
    expect(r.out).toContain('failed: No such file or directory');
    expect(r.out).toContain('Is the server running locally and accepting connections on that socket?');
  });
  it('sudo -u postgres psql: create database, user, grant; the password is a secret', async () => {
    const { run, m, log } = await withDb(['postgresql']);
    const r = await run('sudo -u postgres psql', ["CREATE DATABASE app;", "CREATE USER app WITH PASSWORD 'pw';", "GRANT ALL PRIVILEGES ON DATABASE app TO app;", '\\l', '\\q']);
    expect(r.exit).toBe(0);
    expect(r.out).toContain('postgres=# ');
    for (const w of ['CREATE DATABASE', 'CREATE ROLE', 'GRANT']) expect(r.out).toContain(`${w}\n`);
    expect(r.out).toContain('List of databases');
    expect(m.s.dbs.postgres.dbs).toContain('app');
    const e = log.find((x) => x.line.includes('CREATE USER'))!;
    expect(e.line).toBe("psql> CREATE USER app WITH PASSWORD '[secret]';");
    expect(e.secrets).toEqual(['pw']);
    expect(log.some((x) => x.line.includes("'pw'"))).toBe(false);
  });
  it('syntax errors and continuation prompt', async () => {
    const { run, tty } = await withDb(['postgresql']);
    const r = await run('sudo -u postgres psql', ['foo bar;', 'SELECT', '1;', '\\q']);
    expect(r.out).toContain('ERROR:  syntax error at or near "foo"');
    expect(tty.prompts.map((p) => p.prompt)).toContain('postgres-# ');
  });
  it('psql -c and createdb', async () => {
    const { run, m } = await withDb(['postgresql']);
    expect((await run('sudo -u postgres createdb shop')).exit).toBe(0);
    expect(m.s.dbs.postgres.dbs).toContain('shop');
    const r = await run('sudo -u postgres psql -c "select version();"');
    expect(r.out).toContain('PostgreSQL 16.4');
    const dup = await run('sudo -u postgres createdb shop');
    expect(dup.out).toContain('createdb: error: database creation failed: ERROR:  database "shop" already exists');
  });
  it('listens on 127.0.0.1:5432 while running', async () => {
    const { run } = await withDb(['postgresql']);
    expect((await run('ss -tlnp')).out).toContain('127.0.0.1:5432');
    await run('systemctl stop postgresql');
    expect((await run('ss -tlnp')).out).not.toContain(':5432');
  });
});

describe('mysql', () => {
  it('non-root login hits auth_socket', async () => {
    const { run } = await withDb(['mysql-server'], 'deploy');
    const r = await run('mysql -u root');
    expect(r.exit).toBe(1);
    expect(r.out).toBe("ERROR 1698 (28000): Access denied for user 'root'@'localhost'\n");
  });
  it('sudo mysql REPL', async () => {
    const { run, m, log } = await withDb(['mysql-server']);
    const r = await run('sudo mysql', ['SHOW DATABASES;', 'CREATE DATABASE app;', "CREATE USER 'u'@'localhost' IDENTIFIED BY 'secretpw';", "GRANT ALL PRIVILEGES ON app.* TO 'u'@'localhost';", 'FLUSH PRIVILEGES;', 'bogus;', 'exit']);
    expect(r.out).toContain('| information_schema |');
    expect(r.out).toContain('Query OK, 1 row affected');
    expect(r.out).toContain('ERROR 1064 (42000): You have an error in your SQL syntax;');
    expect(r.out).toContain('Bye');
    expect(m.s.dbs.mysql.dbs).toContain('app');
    const e = log.find((x) => x.line.includes('CREATE USER'))!;
    expect(e.line).toBe("mysql> CREATE USER 'u'@'localhost' IDENTIFIED BY '[secret]';");
    expect(e.secrets).toEqual(['secretpw']);
  });
  it('mysql_secure_installation on auth_socket skips the root password', async () => {
    const { run, tty } = await withDb(['mysql-server']);
    const r = await run('mysql_secure_installation', ['n', 'y', 'y', 'y', 'y']);
    expect(r.out).toContain('Securing the MySQL server deployment.');
    expect(r.out).toContain('Skipping password set for root as authentication with auth_socket is used by default.');
    expect(tty.prompts.some((p) => p.prompt.startsWith('New password'))).toBe(false);
    expect(r.out).toContain('All done!');
  });
  it('mysql_secure_installation with a root password offers to change it; VALIDATE y fails', async () => {
    const { run, log, tty } = await withDb(['mysql-server']);
    await run('sudo mysql', ["ALTER USER 'root'@'localhost' IDENTIFIED WITH mysql_native_password BY 'oldpw';", 'exit']);
    const r = await run('mysql_secure_installation', ['oldpw', 'n', 'y', 'newpw', 'newpw', 'y', 'y', 'y', 'y']);
    expect(r.out).toContain('Using existing password for root.');
    expect(r.out).toContain('Change the password for root ? ((Press y|Y for Yes, any other key for No) : ');
    expect(r.out).toContain('All done!');
    expect(log[log.length - 1].secrets).toEqual(expect.arrayContaining(['oldpw', 'newpw']));
    expect((await run('mysql -u root -p', ['oldpw'])).out).toContain('ERROR 1045');
    expect((await run('mysql -u root -p', ['newpw', 'exit'])).out).toContain('mysql> ');
    void tty;
    const v = await run('mysql_secure_installation', ['newpw', 'y']);
    expect(v.exit).toBe(1);
    expect(v.out).toContain('[lab] the VALIDATE PASSWORD component is not simulated in this lab');
  });
});

describe('redis', () => {
  it('stopped: connection refused', async () => {
    const { run } = await withDb(['redis-server', 'redis-tools']);
    await run('systemctl stop redis-server');
    const r = await run('redis-cli ping');
    expect(r.exit).toBe(1);
    expect(r.out).toBe('Could not connect to Redis at 127.0.0.1:6379: Connection refused\n');
  });
  it('ping, set, get', async () => {
    const { run } = await withDb(['redis-server']);
    expect((await run('redis-cli ping')).out).toBe('PONG\n');
    expect((await run('redis-cli set k v')).out).toBe('OK\n');
    expect((await run('redis-cli get k')).out).toBe('"v"\n');
    expect((await run('redis-cli get nope')).out).toBe('(nil)\n');
    expect((await run('ss -tlnp')).out).toContain('127.0.0.1:6379');
  });
});

describe('docker databases', () => {
  it('docker exec psql / mysql reach their own databases', async () => {
    const { run } = await withDb(['docker.io']);
    await run('docker run -d --name pg -e POSTGRES_PASSWORD=x postgres:16');
    const r = await run('docker exec -it pg psql -U postgres', ['CREATE DATABASE inner;', '\\l', '\\q']);
    expect(r.out).toContain('CREATE DATABASE\n');
    expect(r.out).toContain('inner');
    await run('docker run -d --name my -e MYSQL_ROOT_PASSWORD=rp mysql:8');
    const bad = await run('docker exec -it my mysql -uroot -p', ['no']);
    expect(bad.out).toContain('ERROR 1045 (28000)');
    const ok = await run('docker exec -it my mysql -uroot -p', ['rp', 'SHOW DATABASES;', 'exit']);
    expect(ok.out).toContain('| information_schema |');
  });
});

describe('db details', () => {
  it('redis-cli -a is redacted from the logged password list', async () => {
    const { run, log } = await withDb(['redis-server']);
    await run('redis-cli -a hunter2 ping');
    expect(log[log.length - 1].secrets).toContain('hunter2');
  });
  it('\\l prints a psql table', async () => {
    const { run } = await withDb(['postgresql']);
    const r = await run('sudo -u postgres psql -l');
    expect(r.out).toContain(' template0 | postgres | UTF8     | libc            | C.UTF-8 | C.UTF-8 |            |           | =c/postgres          +');
    expect(r.out).toContain('(3 rows)');
  });
  it('a container client works without the host packages', async () => {
    const { run } = await withDb(['docker.io']);
    await run('docker run -d --name cache redis:7');
    const r = await run('docker exec cache redis-cli ping');
    expect(r.out).toBe('PONG\n');
    expect((await run('docker exec cache psql')).exit).toBe(126);
  });
});

describe('R28: passwords never reach saved state or logs', () => {
  it('serialized state has no database password; hashes still authenticate after a reload', async () => {
    const { run, m } = await withDb(['postgresql', 'mysql-server', 'redis-server', 'docker.io']);
    await run('sudo -u postgres psql', ["CREATE USER app WITH PASSWORD 'S3cretPgPw';", '\\q']);
    await run('sudo mysql', ["CREATE USER 'u'@'localhost' IDENTIFIED BY 'S3cretMyPw';", 'exit']);
    await run('docker run -d --name my -e MYSQL_ROOT_PASSWORD=S3cretBoxPw mysql:8');
    await run('docker run -d --name cache redis:7');
    await run('docker exec cache redis-cli set k keepme');
    const json = serializeForStorage(m);
    for (const p of ['S3cretPgPw', 'S3cretMyPw', 'S3cretBoxPw']) expect(json).not.toContain(p);
    const m2 = Machine.load(json, () => m.now());
    const l2 = await lab();
    l2.m.s = m2.s;
    l2.m.fs = m2.fs;
    const ok = await l2.run('docker exec -it my mysql -uroot -p', ['S3cretBoxPw', 'exit']);
    expect(ok.out).toContain('mysql> ');
    const bad = await l2.run('docker exec -it my mysql -uroot -p', ['[secret]']);
    expect(bad.out).toContain('ERROR 1045');
    expect((await l2.run('docker exec cache redis-cli get k')).out).toBe('"keepme"\n');
  });
  it('host redis data survives serialization', async () => {
    const { run, m } = await withDb(['redis-server']);
    await run('redis-cli set a 1');
    const m2 = Machine.load(serializeForStorage(m), () => m.now());
    expect(Object.keys(m2.s.dbs.redis ?? {})).toHaveLength(1);
  });
  it('redaction rules for SQL and redis lines', () => {
    expect(redactSecrets(`mysql -e "SET PASSWORD = 'x1'"`).secrets).toEqual(['x1']);
    expect(redactSecrets(`mysql -e "ALTER USER 'u'@'h' IDENTIFIED BY 'x2'"`).secrets).toEqual(['x2']);
    expect(redactSecrets(`mysql -e "SET PASSWORD FOR 'u'@'h' = PASSWORD('x3')"`).secrets).toEqual(['x3']);
    expect(redactSecrets('redis-cli config set requirepass x4').line).toBe('redis-cli config set requirepass [secret]');
    expect(redactSecrets('redis-cli -h db auth bob x5').secrets).toEqual(['x5']);
  });
  it('a password on a continuation line is captured in the statement entry', async () => {
    const { run, log } = await withDb(['postgresql']);
    await run('sudo -u postgres psql', ['CREATE USER bob', "WITH PASSWORD 'ContPw';", '\\q']);
    const e = log.find((x) => x.line.includes('CREATE USER'))!;
    expect(e.secrets).toEqual(['ContPw']);
    expect(e.line).not.toContain('ContPw');
  });
  it('redis REPL: requirepass and AUTH are redacted', async () => {
    const { run, log } = await withDb(['redis-server']);
    await run('redis-cli', ['config set requirepass RedisPw', 'quit']);
    const e = log.find((x) => x.line.includes('requirepass'))!;
    expect(e.line).toBe('redis-cli> config set requirepass [secret]');
    expect(e.secrets).toEqual(['RedisPw']);
  });
});

describe('password hashing', () => {
  it('sha256 and hashPw', async () => {
    const { hashPw, checkPw } = await import('../../src/lab/core/dbpw');
    const { sha256Hex } = await import('../../src/lab/core/sha256');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const h = hashPw('x');
    expect(checkPw(h, 'x')).toBe(true);
    expect(checkPw(h, 'y')).toBe(false);
  });
  it('hashes stored by earlier versions still check (vectors from node:crypto)', async () => {
    const { checkPw } = await import('../../src/lab/core/dbpw');
    const salt = '0011223344556677';
    expect(checkPw(`$lab$${salt}$71a8bc915b44225907607e2d4dbe6a6a9007a8697ce0535de7175409998d86da`, 'S3cret')).toBe(true);
    expect(checkPw(`$lab$${salt}$2584fcdbd6104b055c9ddb66356b803c05c8054299fbdf4f3e93085a2ed42567`, 'pässwörd ✓')).toBe(true);
    expect(checkPw(`$lab$${salt}$71a8bc915b44225907607e2d4dbe6a6a9007a8697ce0535de7175409998d86da`, 'S3cre')).toBe(false);
  });
});

describe('REPL meta commands', () => {
  it('\\q works while a statement is open', async () => {
    const { run, tty } = await withDb(['postgresql']);
    const r = await run('sudo -u postgres psql', ['SELECT', '\\q', 'SELECT 1;']);
    expect(r.exit).toBe(0);
    expect(tty.prompts.filter((p) => p.prompt === 'postgres=# ' || p.prompt === 'postgres-# ')).toHaveLength(2);
  });
});
