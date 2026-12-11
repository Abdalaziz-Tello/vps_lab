import { describe, it, expect } from 'vitest';
import { redactSecrets } from '../../src/lab/sync/redact';

const r = (line: string) => redactSecrets(line);
const same = (line: string) => expect(r(line)).toEqual({ line, secrets: [] });

describe('redactSecrets', () => {
  it('mysql -p<pw>', () => {
    expect(r('mysql -u root -pS3cret')).toEqual({ line: 'mysql -u root -p[secret]', secrets: ['S3cret'] });
    expect(r("mysqladmin -uroot -p'a b' status")).toEqual({ line: "mysqladmin -uroot -p'[secret]' status", secrets: ['a b'] });
    expect(r('sudo mysqldump -pXyz db > d.sql')).toEqual({ line: 'sudo mysqldump -p[secret] db > d.sql', secrets: ['Xyz'] });
    expect(r('docker exec -it db mysql -uroot -phunter2')).toEqual({ line: 'docker exec -it db mysql -uroot -p[secret]', secrets: ['hunter2'] });
    expect(r('docker exec db sh -c "mysql -uroot -phunter2"')).toEqual({ line: 'docker exec db sh -c "mysql -uroot -p[secret]"', secrets: ['hunter2'] });
  });
  it('mysql -p with a space means prompt + database name: not redacted', () => {
    same('mysql -u root -p mydb');
    same('mysql -p');
    same('mysql -u root -p');
    same('mysqldump -u root -p appdb > a.sql');
  });
  it('mysql: other options and shell variables are left alone', () => {
    same('mysql -P 3306 -h 127.0.0.1');
    same('mysql -u root -p"$DBPASS"');
    same('apt install mysql-server -y');
    same('mysql --protocol=tcp');
  });
  it('--password=', () => {
    expect(r('mysql --user=root --password=pw1 -e "show databases"')).toEqual({ line: 'mysql --user=root --password=[secret] -e "show databases"', secrets: ['pw1'] });
    expect(r("pg_dump --password='p w' x")).toEqual({ line: "pg_dump --password='[secret]' x", secrets: ['p w'] });
  });
  it('--password with a space is not redacted (not a valid form)', () => same('mysql --password mydb'));
  it('PASSWORD / IDENTIFIED BY literals', () => {
    expect(r("CREATE USER app WITH PASSWORD 'x1';")).toEqual({ line: "CREATE USER app WITH PASSWORD '[secret]';", secrets: ['x1'] });
    expect(r('ALTER USER app PASSWORD "y2"')).toEqual({ line: 'ALTER USER app PASSWORD "[secret]"', secrets: ['y2'] });
    expect(r(`sudo -u postgres psql -c "CREATE USER app WITH PASSWORD 'x1';"`)).toEqual({ line: `sudo -u postgres psql -c "CREATE USER app WITH PASSWORD '[secret]';"`, secrets: ['x1'] });
    expect(r(`mysql -e "CREATE USER 'a'@'localhost' IDENTIFIED BY 'pw3';"`)).toEqual({ line: `mysql -e "CREATE USER 'a'@'localhost' IDENTIFIED BY '[secret]';"`, secrets: ['pw3'] });
    expect(r("create user a identified with mysql_native_password by 'pw4'")).toEqual({ line: "create user a identified with mysql_native_password by '[secret]'", secrets: ['pw4'] });
    expect(r("alter user a with encrypted password 'pw5'").secrets).toEqual(['pw5']);
  });
  it('chpasswd', () => {
    expect(r("echo 'ali:pw' | chpasswd")).toEqual({ line: "echo 'ali:[secret]' | chpasswd", secrets: ['pw'] });
    expect(r('echo "ali:p:w d" | sudo chpasswd')).toEqual({ line: 'echo "ali:[secret]" | sudo chpasswd', secrets: ['p:w d'] });
    expect(r("chpasswd <<< 'ali:pw'")).toEqual({ line: "chpasswd <<< 'ali:[secret]'", secrets: ['pw'] });
  });
  it('echo X | sudo -S / passwd --stdin', () => {
    expect(r('echo "hunter2" | sudo -S apt update')).toEqual({ line: 'echo "[secret]" | sudo -S apt update', secrets: ['hunter2'] });
    expect(r('echo pw | sudo -S -k ls')).toEqual({ line: 'echo [secret] | sudo -S -k ls', secrets: ['pw'] });
    expect(r("echo -n 'pw' | passwd --stdin ali")).toEqual({ line: "echo -n '[secret]' | passwd --stdin ali", secrets: ['pw'] });
  });
  it('echo into something else is not redacted', () => {
    same('echo hello | cat');
    same('echo "hunter2" | sudo tee /etc/x');
  });
  it('*_PASSWORD= env', () => {
    expect(r('docker run -d -e MYSQL_ROOT_PASSWORD=rootpw mysql')).toEqual({ line: 'docker run -d -e MYSQL_ROOT_PASSWORD=[secret] mysql', secrets: ['rootpw'] });
    expect(r('docker run -e POSTGRES_PASSWORD="pg pw" postgres')).toEqual({ line: 'docker run -e POSTGRES_PASSWORD="[secret]" postgres', secrets: ['pg pw'] });
    expect(r('export DB_PASSWORD=abc123')).toEqual({ line: 'export DB_PASSWORD=[secret]', secrets: ['abc123'] });
    expect(r('PGPASSWORD=pw psql -h localhost -U app')).toEqual({ line: 'PGPASSWORD=[secret] psql -h localhost -U app', secrets: ['pw'] });
    expect(r('echo "DB_PASSWORD=abc" >> .env')).toEqual({ line: 'echo "DB_PASSWORD=[secret]" >> .env', secrets: ['abc'] });
  });
  it('env values that are variables or empty are left alone', () => {
    same('export DB_PASSWORD=$OTHER');
    same('export DB_PASSWORD=');
    same('docker run -e POSTGRES_PASSWORD mysql');
  });
  it('https://user:token@host', () => {
    expect(r('git clone https://ali:ghp_abc123@github.com/ali/app.git')).toEqual({ line: 'git clone https://ali:[secret]@github.com/ali/app.git', secrets: ['ghp_abc123'] });
    same('git clone https://github.com/ali/app.git');
    same('curl https://example.com:8080/x');
  });
  it('postgresql://user:pw@host', () => {
    expect(r('psql postgresql://app:pw9@localhost/db')).toEqual({ line: 'psql postgresql://app:[secret]@localhost/db', secrets: ['pw9'] });
    expect(r("psql 'postgres://app:pw9@localhost:5432/db'")).toEqual({ line: "psql 'postgres://app:[secret]@localhost:5432/db'", secrets: ['pw9'] });
  });
  it('sshpass -p', () => {
    expect(r('sshpass -p hunter2 ssh ali@203.0.113.10')).toEqual({ line: 'sshpass -p [secret] ssh ali@203.0.113.10', secrets: ['hunter2'] });
    expect(r("sshpass -p'a b' ssh -p 2222 host")).toEqual({ line: "sshpass -p'[secret]' ssh -p 2222 host", secrets: ['a b'] });
  });
  it('htpasswd -b', () => {
    expect(r('htpasswd -b /etc/nginx/.htpasswd ali pw')).toEqual({ line: 'htpasswd -b /etc/nginx/.htpasswd ali [secret]', secrets: ['pw'] });
    expect(r('sudo htpasswd -bc /etc/nginx/.htpasswd ali "p w"')).toEqual({ line: 'sudo htpasswd -bc /etc/nginx/.htpasswd ali "[secret]"', secrets: ['p w'] });
    expect(r('htpasswd -c -b f ali pw')).toEqual({ line: 'htpasswd -c -b f ali [secret]', secrets: ['pw'] });
    expect(r('htpasswd -bn ali pw')).toEqual({ line: 'htpasswd -bn ali [secret]', secrets: ['pw'] });
    same('htpasswd -c /etc/nginx/.htpasswd ali');
  });
  it('curl -u user:pw', () => {
    expect(r('curl -u admin:pw1 http://localhost/')).toEqual({ line: 'curl -u admin:[secret] http://localhost/', secrets: ['pw1'] });
    expect(r("curl --user 'admin:p w' http://x")).toEqual({ line: "curl --user 'admin:[secret]' http://x", secrets: ['p w'] });
    expect(r('curl -uadmin:pw1 http://x')).toEqual({ line: 'curl -uadmin:[secret] http://x', secrets: ['pw1'] });
    same('curl -u admin http://x');
  });
  it('several secrets keep line order', () => {
    const out = r('PGPASSWORD=a mysql -uroot -pb -e "create user x identified by \'c\'"');
    expect(out.secrets).toEqual(['a', 'b', 'c']);
    expect(out.line).toBe('PGPASSWORD=[secret] mysql -uroot -p[secret] -e "create user x identified by \'[secret]\'"');
  });
  it('is idempotent on already redacted text and leaves plain lines alone', () => {
    same('mysql -u root -p[secret]');
    same("CREATE USER app WITH PASSWORD '[secret]';");
    same('ls -la /etc');
    same('');
    same('passwd ali');
  });
});

describe('redactSecrets: command position and false negatives (fix round 1)', () => {
  it('does not redact when the command word is not in command position', () => {
    same('docker exec mysql ls -pa');
    same('docker run -d --name mysql -p3306:3306 mysql:8');
    same('mkdir /var/lib/mysql -pv');
    same('sudo systemctl status mysql -l');
    same('cd /etc/mysql && ls -pa');
    same('sshpass -f pw.txt ssh -p 2222 ali@host');
    same('sshpass -e ssh -p 22 host');
  });
  it('still redacts in command position (start, sudo, pipes, lists, sh -c, docker exec)', () => {
    expect(r('ls | mysql -pAb').secrets).toEqual(['Ab']);
    expect(r('cd /x && mysql -pAb').secrets).toEqual(['Ab']);
    expect(r('sudo -u root mysql -pAb').secrets).toEqual(['Ab']);
    expect(r("bash -c 'mysql -pAb'").secrets).toEqual(['Ab']);
    expect(r('/usr/bin/mysql -pAb').secrets).toEqual(['Ab']);
    expect(r('docker exec -u root -it db mysql -pAb').secrets).toEqual(['Ab']);
    expect(r('docker compose exec db mysql -pAb').secrets).toEqual(['Ab']);
    expect(r('PGPASSWORD=x sudo mysql -pAb').secrets).toEqual(['x', 'Ab']);
    expect(r('sshpass -p pw ssh -p 2222 host')).toEqual({ line: 'sshpass -p [secret] ssh -p 2222 host', secrets: ['pw'] });
    expect(r('sshpass -d 3 -p pw ssh host').secrets).toEqual(['pw']);
  });
  it('catches token-only URLs and printf / sudo -u -S pipes', () => {
    expect(r('git remote set-url origin https://ghp_tok@github.com/a/b.git')).toEqual({ line: 'git remote set-url origin https://[secret]@github.com/a/b.git', secrets: ['ghp_tok'] });
    same('git clone ssh://git@github.com/a/b.git');
    expect(r("printf 'pw\\n' | sudo -S ls")).toEqual({ line: "printf '[secret]\\n' | sudo -S ls", secrets: ['pw'] });
    expect(r("printf '%s\\n' pw | sudo -S ls")).toEqual({ line: "printf '%s\\n' [secret] | sudo -S ls", secrets: ['pw'] });
    expect(r('echo pw | sudo -u postgres -S psql')).toEqual({ line: 'echo [secret] | sudo -u postgres -S psql', secrets: ['pw'] });
    same("printf 'hello\\n' | sudo tee /x");
  });
});

describe('redactSecrets: fix round 2', () => {
  it('printf into chpasswd', () => {
    expect(r("printf 'ali:pw\\n' | chpasswd")).toEqual({ line: "printf 'ali:[secret]\\n' | chpasswd", secrets: ['pw'] });
    expect(r("printf '%s\\n' 'ali:pw' | sudo chpasswd").secrets).toEqual(['pw']);
  });
  it('MYSQL_PWD and *_PWD= prefix assignments', () => {
    expect(r('MYSQL_PWD=abc mysql -u root')).toEqual({ line: 'MYSQL_PWD=[secret] mysql -u root', secrets: ['abc'] });
    expect(r('DB_PWD=abc ./run.sh')).toEqual({ line: 'DB_PWD=[secret] ./run.sh', secrets: ['abc'] });
    expect(r('APP_PASSWORD=abc node app.js').secrets).toEqual(['abc']);
    same('PWD=/root ls');
    same('echo $OLDPWD');
  });
});

describe('redactSecrets: final review', () => {
  it('docker login -p / --password with a space, -pX, --password=X', () => {
    expect(r('docker login -u abd -p S3cret')).toEqual({ line: 'docker login -u abd -p [secret]', secrets: ['S3cret'] });
    expect(r('docker login --password S3cret')).toEqual({ line: 'docker login --password [secret]', secrets: ['S3cret'] });
    expect(r('sudo docker login -u abd --password "a b" registry.example.com')).toEqual({ line: 'sudo docker login -u abd --password "[secret]" registry.example.com', secrets: ['a b'] });
    expect(r('docker login -pS3cret')).toEqual({ line: 'docker login -p[secret]', secrets: ['S3cret'] });
    expect(r('docker login --password=S3cret')).toEqual({ line: 'docker login --password=[secret]', secrets: ['S3cret'] });
  });
  it('docker: -p of other subcommands is a port, not a password', () => {
    same('docker run -d -p 8080:80 nginx');
    same('docker login -u abd');
    same('docker exec -it web bash');
    same('docker login --password-stdin');
  });
  it('echo <literal> | docker login --password-stdin', () => {
    expect(r('echo S3cret | docker login -u abd --password-stdin')).toEqual({ line: 'echo [secret] | docker login -u abd --password-stdin', secrets: ['S3cret'] });
    expect(r("printf '%s' S3cret | sudo docker login --password-stdin -u abd")).toEqual({ line: "printf '%s' [secret] | sudo docker login --password-stdin -u abd", secrets: ['S3cret'] });
    same('echo $TOKEN | docker login -u abd --password-stdin');
  });
  it('URL credentials with an empty user name', () => {
    expect(r('redis-cli -u redis://:pw@127.0.0.1:6379')).toEqual({ line: 'redis-cli -u redis://:[secret]@127.0.0.1:6379', secrets: ['pw'] });
    expect(r('psql postgresql://:pw@host/db')).toEqual({ line: 'psql postgresql://:[secret]@host/db', secrets: ['pw'] });
    same('curl http://127.0.0.1:8080/');
  });
  it('DB_PASS and *_PASS assignments', () => {
    expect(r('DB_PASS=abc node app.js')).toEqual({ line: 'DB_PASS=[secret] node app.js', secrets: ['abc'] });
    expect(r('export REDIS_PASS=xyz')).toEqual({ line: 'export REDIS_PASS=[secret]', secrets: ['xyz'] });
    expect(r('docker run -e DB_PASS=q1 app').secrets).toEqual(['q1']);
    same('BYPASS=1 make');
  });
});
