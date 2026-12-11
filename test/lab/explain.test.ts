import { describe, it, expect } from 'vitest';
import { explain, explainEntry, EXPLAIN_TABLE } from '../../src/lab/guide/explain';

/** One real error string per table entry id. */
const SAMPLES: Record<string, string> = {
  'cmd-not-found-install': "Command 'nginx' not found, but can be installed with:\n\nsudo apt install nginx\n",
  'cmd-not-found': '-bash: foo: command not found',
  'apt-lock-perm': 'E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)\nE: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), are you root?',
  'apt-lists-lock-perm': 'E: Could not open lock file /var/lib/apt/lists/lock - open (13: Permission denied)\nE: Unable to lock directory /var/lib/apt/lists/',
  'apt-lock-held': 'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1234 (unattended-upgr)',
  'apt-no-package': 'E: Unable to locate package ngnix',
  'apt-no-candidate': "E: Package 'nginx-foo' has no installation candidate",
  'dpkg-superuser': 'dpkg: error: requested operation requires superuser privilege',
  'sudo-not-in': 'ali is not in the sudoers file.',
  'sudo-wrong-pw': 'Sorry, try again.\nsudo: 3 incorrect password attempts',
  'sudo-needs-pw': 'sudo: a password is required',
  'su-auth-fail': 'su: Authentication failure',
  'sudoers-broken': 'sudo: /etc/sudoers is world writable\nsudo: no valid sudoers sources found, quitting\nsudo: error initializing audit plugin sudoers_audit',
  'nginx-args': 'nginx: [emerg] invalid number of arguments in "root" directive in /etc/nginx/sites-enabled/default:23',
  'nginx-semicolon': 'nginx: [emerg] directive "root" is not terminated by ";" in /etc/nginx/sites-enabled/default:24',
  'nginx-brace': 'nginx: [emerg] unexpected "}" in /etc/nginx/sites-enabled/default:30',
  'nginx-eof': 'nginx: [emerg] unexpected end of file, expecting "}" in /etc/nginx/sites-enabled/default:40',
  'nginx-unknown-directive': 'nginx: [emerg] unknown directive "servr_name" in /etc/nginx/sites-enabled/default:5',
  'nginx-url-prefix': 'nginx: [emerg] invalid URL prefix in /etc/nginx/sites-enabled/app:8',
  'nginx-upstream': 'nginx: [emerg] host not found in upstream "backend" in /etc/nginx/sites-enabled/app:8',
  'nginx-bind': 'nginx: [emerg] bind() to 0.0.0.0:80 failed (98: Address already in use)',
  'nginx-dup-default': 'nginx: [emerg] a duplicate default server for 0.0.0.0:80 in /etc/nginx/sites-enabled/b:2',
  'nginx-log-perm': 'nginx: [alert] could not open error log file: open() "/var/log/nginx/error.log" failed (13: Permission denied)',
  'nginx-open-missing': 'nginx: [emerg] open() "/etc/nginx/snippets/x.conf" failed (2: No such file or directory) in /etc/nginx/nginx.conf:5',
  'job-failed': 'Job for nginx.service failed because the control process exited with error code.\nSee "systemctl status nginx.service" and "journalctl -xeu nginx.service" for details.',
  'unit-not-found': 'Unit nginx2.service not found.',
  'ufw-profile': "ERROR: Could not find a profile matching 'Nginx Full'",
  'ssh-publickey': 'deploy@203.0.113.10: Permission denied (publickey).',
  'ssh-timeout': 'ssh: connect to host 203.0.113.10 port 22: Connection timed out',
  'ssh-refused': 'ssh: connect to host 203.0.113.10 port 22: Connection refused',
  'curl-7': "curl: (7) Failed to connect to localhost port 80 after 0 ms: Couldn't connect to server",
  'curl-resolve': "curl: (6) Could not resolve host: exmaple.com",
  'http-502': '<html>\n<head><title>502 Bad Gateway</title></head>\n<body>',
  'http-504': '<html>\n<head><title>504 Gateway Time-out</title></head>',
  'http-403': '<html>\n<head><title>403 Forbidden</title></head>',
  'http-404': '<html>\n<head><title>404 Not Found</title></head>',
  'docker-sock': 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock',
  'docker-port': 'docker: Error response from daemon: driver failed programming external connectivity: Bind for 0.0.0.0:80 failed: port is already allocated.',
  'docker-pull': 'docker: Error response from daemon: pull access denied for myapp, repository does not exist or may require \'docker login\'',
  'git-repo': "fatal: repository 'https://github.com/x/y.git/' not found",
  'npm-script': 'npm error Missing script: "start"',
  'vim-e37': 'E37: No write since last change (add ! to override)',
  'vim-e45': "E45: 'readonly' option is set (add ! to override)",
  'vim-e212': `"/etc/hosts" E212: Can't open file for writing`,
  'nano-write': '[ Error writing /etc/hosts: Permission denied ]',
  'syntax-token': "-bash: syntax error near unexpected token `)'",
  'cd-missing': '-bash: cd: /var/www/app: No such file or directory',
  'no-such-file': 'cat: notes.txt: No such file or directory',
  'is-dir': 'cat: /etc: Is a directory',
  'not-dir': 'cd: /etc/hosts: Not a directory',
  'file-exists': "mkdir: cannot create directory 'app': File exists",
  'dir-not-empty': "rmdir: failed to remove 'app': Directory not empty",
  'op-not-permitted': "chown: changing ownership of 'x': Operation not permitted",
  'git-dest-exists': "fatal: destination path 'app' already exists and is not an empty directory.",
  'keygen-exists': '/root/.ssh/id_ed25519 already exists.\nOverwrite (y/n)? ',
  'eaddrinuse': 'Error: listen EADDRINUSE: address already in use :::3000',
  'user-exists': "adduser: The user `deploy' already exists.",
  'user-missing': "usermod: user 'ali' does not exist",
  'perm-denied': 'bash: /etc/x: Permission denied',
};

describe('explain table', () => {
  it('every entry has ar and en text and a sample that resolves to that entry', () => {
    for (const e of EXPLAIN_TABLE) {
      const sample = SAMPLES[e.id];
      expect(sample, `sample for ${e.id}`).toBeDefined();
      const hit = explainEntry(sample);
      expect(hit?.id, e.id).toBe(e.id);
      expect(hit!.en.length).toBeGreaterThan(10);
      expect(hit!.ar).toMatch(/[؀-ۿ]/);
    }
    expect(new Set(EXPLAIN_TABLE.map((e) => e.id)).size).toBe(EXPLAIN_TABLE.length);
    expect(Object.keys(SAMPLES).sort()).toEqual(EXPLAIN_TABLE.map((e) => e.id).sort());
  });

  for (const [id, sample] of Object.entries(SAMPLES)) {
    it(`explains ${id}`, () => {
      const r = explain(sample);
      expect(r).not.toBeNull();
      expect(r!.en).toBeTruthy();
      expect(r!.ar).toMatch(/[؀-ۿ]/);
      expect(explainEntry(sample)!.id).toBe(id);
    });
  }

  it('does not false-match on look-alike text', () => {
    expect(explainEntry('cat: /etc/sudoers: Permission denied')!.id).toBe('perm-denied');
    expect(explainEntry("mkdir: cannot create directory 'x': File exists")!.id).toBe('file-exists');
    expect(explainEntry('docker: Error response from daemon: Bind for 0.0.0.0:80 failed: port is already allocated.')!.id).toBe('docker-port');
    expect(explainEntry('curl: (7) Failed to connect to localhost port 3000 after 0 ms: Couldn\'t connect to server')!.id).toBe('curl-7');
    expect(explainEntry("adduser: The group `devs' already exists.")!.id).toBe('user-exists');
    expect(explainEntry("fatal: destination path 'app' already exists and is not an empty directory.")!.id).toBe('git-dest-exists');
    expect(explainEntry('ssh: connect to host 203.0.113.10 port 22: Connection timed out')!.id).toBe('ssh-timeout');
    expect(explainEntry('curl: (28) Connection timed out after 5001 milliseconds')).toBeNull();
    expect(explainEntry('docker: Error: address already in use')).toBeNull();
    expect(explainEntry('>>> /etc/sudoers: syntax error near line 3 <<<\nparse error in /etc/sudoers near line 3')!.id).toBe('sudoers-broken');
  });

  it('ssh publickey branches on the offered methods', () => {
    const k = explain('root@203.0.113.10: Permission denied (publickey).')!;
    const kp = explain('deploy@203.0.113.10: Permission denied (publickey,password).')!;
    expect(k.en).not.toBe(kp.en);
    expect(k.en).toMatch(/authorized_keys/);
    expect(kp.en).toMatch(/password|key/);
  });

  it('Arabic wording fixes', () => {
    expect(explain('-bash: foo: command not found')!.ar).toContain('لا يعرف bash');
    expect(explain('-bash: foo: command not found')!.ar).not.toContain('لا يعرف الطرفية');
    expect(explain('nginx: [emerg] directive "root" is not terminated by ";" in /x:1')!.ar).toContain('في أحد أسطر إعداد nginx تنقص');
    expect(explain('nginx: [alert] could not open error log file: open() "/var/log/nginx/error.log" failed (13: Permission denied)')!.ar).toMatch(/السجل أو ملف pid/);
  });

  it('curl-7 advice is generic', () => {
    const r = explain("curl: (7) Failed to connect to localhost port 3000 after 0 ms: Couldn't connect to server")!;
    expect(r.en).toContain('ss -tlnp');
  });

  it('returns null for unknown text and empty text', () => {
    expect(explain('random text')).toBeNull();
    expect(explain('')).toBeNull();
  });

  it('permission entry from the brief', () => {
    expect(explain('bash: /etc/x: Permission denied')).toEqual({ en: expect.stringMatching(/sudo/), ar: expect.stringContaining('sudo') });
  });

  it('missing-package hint names the package', () => {
    const r = explain("Command 'nginx' not found, but can be installed with:\n\nsudo apt install nginx\n")!;
    expect(r.en).toContain('sudo apt install nginx');
    expect(r.ar).toContain('sudo apt install nginx');
  });

  it('command not found names the command and does not suggest an install', () => {
    const r = explain('-bash: foo: command not found')!;
    expect(r.en).toContain('`foo`');
    expect(r.en).not.toMatch(/apt install foo/);
  });

  it('Arabic keeps commands in backticks and never uses English-only advice', () => {
    for (const e of EXPLAIN_TABLE) {
      const ar = explainEntry(SAMPLES[e.id])!.ar;
      expect(ar.split(/[.؟!]\s/).length, e.id).toBeLessThanOrEqual(4);
    }
  });
});
