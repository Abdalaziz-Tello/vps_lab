import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { Machine } from '../../src/lab/core/machine';
import { addUser } from '../../src/lab/core/users';
import type { RepoFetchResult, RepoFetcher, RepoFile } from '../../src/lab/types';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const SHA1 = '1a2b3c4d'.repeat(5);
const SHA2 = '5e6f7a8b'.repeat(5);

const V1: RepoFile[] = [
  { path: 'index.html', mode: 0o664, data: '<h1>v1</h1>\n' },
  { path: 'css/site.css', mode: 0o664, data: 'body{}\n' },
  { path: 'deploy.sh', mode: 0o775, data: '#!/bin/sh\necho hi\n' },
  { path: 'logo.png', mode: 0o664, size: 2048, binary: true },
];
const V2: RepoFile[] = [
  { path: 'index.html', mode: 0o664, data: '<h1>v2</h1>\n<p>new</p>\n' },
  { path: 'css/site.css', mode: 0o664, data: 'body{}\n' },
  { path: 'deploy.sh', mode: 0o775, data: '#!/bin/sh\necho hi\n' },
  { path: 'logo.png', mode: 0o664, size: 2048, binary: true },
  { path: 'about.html', mode: 0o664, data: 'about\n' },
];

/** A fake GitHub: `refs` maps `owner/repo@ref` ('' = default branch) to a commit. */
function github(refs: Record<string, { sha: string; ref: string; files: RepoFile[] } | RepoFetchResult>) {
  const calls: string[] = [];
  const fetchRepo: RepoFetcher = async (owner, repo, ref) => {
    calls.push(`${owner}/${repo}@${ref}`);
    const hit = refs[`${owner}/${repo}@${ref}`];
    if (!hit) return { ok: false, error: 'not_found' };
    return 'ok' in hit ? hit : { ok: true, ...hit, files: hit.files.map((f) => ({ ...f })) };
  };
  return { fetchRepo, calls, refs };
}

const defaultRepo = () => github({
  'o/r@': { sha: SHA1, ref: 'main', files: V1 },
  'o/r@main': { sha: SHA1, ref: 'main', files: V1 },
  [`o/r@${SHA1}`]: { sha: SHA1, ref: SHA1, files: V1 },
  [`o/r@${SHA2}`]: { sha: SHA2, ref: SHA2, files: V2 },
  'o/r@dev': { sha: SHA2, ref: 'dev', files: V2 },
});

async function withGit(o: { user?: string } = {}) {
  const l = await lab(o);
  l.m.installPackage('git');
  const gh = defaultRepo();
  l.m.fetchRepo = gh.fetchRepo;
  return { ...l, gh };
}

describe('git availability', () => {
  it('is not installed on a fresh server', async () => {
    const { run } = await lab();
    const r = await run('git --version');
    expect(r.exit).toBe(127);
    expect(r.out).toContain("Command 'git' not found, but can be installed with:");
  });
  it('--version', async () => {
    const { run } = await withGit();
    expect((await run('git --version')).out).toBe('git version 2.43.0\n');
  });
});

describe('git clone without internet access', () => {
  it('prints git\'s real resolve error and a note that cloning is not available in this version', async () => {
    const l = await lab();
    l.m.installPackage('git');
    expect(l.m.fetchRepo).toBeUndefined();
    const r = await l.run('git clone https://github.com/a/b');
    expect(r.exit).toBe(128);
    expect(r.out).toContain("fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com");
    expect(r.out).toMatch(/cloning from the internet is not available in this version of the lab/i);
    expect(r.out).not.toContain('could not reach GitHub');
    expect(r.out).not.toContain('clone failed');
    expect(l.m.fs.exists('/root/b')).toBe(false); // the empty work tree is cleaned up
    expect(l.m.s.repos).toEqual([]);
  });
  it('other git commands behave as before', async () => {
    const l = await lab();
    l.m.installPackage('git');
    expect((await l.run('git --version')).out).toBe('git version 2.43.0\n');
    const r = await l.run('git status');
    expect(r.exit).toBe(128);
    expect(r.out).toContain('fatal: not a git repository');
  });
});

describe('git clone', () => {
  it('clones a public repo: files, owner, modes, .git, s.repos', async () => {
    const { run, m } = await withGit({ user: 'deploy' });
    const r = await run('git clone https://github.com/o/r');
    expect(r.exit).toBe(0);
    expect(r.out).toMatch(/^Cloning into 'r'\.\.\.\nremote: Enumerating objects: \d+, done\.\nremote: Counting objects: 100% \(\d+\/\d+\), done\.\n/);
    expect(r.out).toMatch(/Receiving objects: 100% \(\d+\/\d+\), .+, done\.\n$/);
    const home = '/home/deploy';
    const cred = { uid: 1000, gid: 1000, groups: [1000] };
    expect(m.fs.readFile(`${home}/r/index.html`, cred)).toBe('<h1>v1</h1>\n');
    expect(m.fs.readFile(`${home}/r/css/site.css`, cred)).toBe('body{}\n');
    const sh = m.fs.stat(`${home}/r/deploy.sh`);
    expect(sh.uid).toBe(1000);
    expect(sh.mode).toBe(0o775); // umask 002
    expect(m.fs.stat(`${home}/r/index.html`).mode).toBe(0o664);
    expect(m.fs.readFile(`${home}/r/logo.png`, cred)).toContain('[lab] binary file not downloaded (2048 bytes)');
    expect(m.fs.readFile(`${home}/r/.git/HEAD`, cred)).toBe('ref: refs/heads/main\n');
    expect(m.fs.readFile(`${home}/r/.git/refs/heads/main`, cred)).toBe(`${SHA1}\n`);
    expect(m.fs.readFile(`${home}/r/.git/refs/remotes/origin/HEAD`, cred)).toBe('ref: refs/remotes/origin/main\n');
    expect(m.fs.readFile(`${home}/r/.git/config`, cred)).toContain('[remote "origin"]\n\turl = https://github.com/o/r\n');
    expect(m.s.repos).toHaveLength(1);
    expect(m.s.repos[0]).toMatchObject({ path: `${home}/r`, owner: 'o', repo: 'r', ref: 'main', sha: SHA1, deleted: [] });
  });

  it('accepts .git URLs, a target dir and -b', async () => {
    const { run, m } = await withGit();
    expect((await run('git clone https://github.com/o/r.git /var/www/site')).out).toContain("Cloning into '/var/www/site'...");
    expect(m.fs.exists('/var/www/site/index.html')).toBe(true);
    const r = await run('git clone -b dev https://github.com/o/r.git devsite');
    expect(r.exit).toBe(0);
    expect(m.fs.readFile('/root/devsite/about.html', ROOT)).toBe('about\n');
    expect(m.fs.readFile('/root/devsite/.git/HEAD', ROOT)).toBe('ref: refs/heads/dev\n');
  });

  it('refuses a non-empty destination', async () => {
    const { run } = await withGit();
    await run('mkdir r && touch r/x');
    const r = await run('git clone https://github.com/o/r');
    expect(r.out).toBe("fatal: destination path 'r' already exists and is not an empty directory.\n");
    expect(r.exit).toBe(128);
  });

  it('no write permission', async () => {
    const { run, m, gh } = await withGit({ user: 'deploy' });
    await run('cd /var/www 2>/dev/null || cd /opt');
    const r = await run('git clone https://github.com/o/r');
    expect(r.out).toBe("fatal: could not create work tree dir 'r': Permission denied\n");
    expect(r.exit).toBe(128);
    expect(gh.calls).toEqual([]);
    expect(m.s.repos).toHaveLength(0);
  });

  it('an existing empty directory must be writable for the user', async () => {
    const { run, m, gh } = await withGit({ user: 'deploy' });
    m.fs.mkdir('/srv/app', ROOT, { parents: true, mode: 0o755 });
    const r = await run('git clone https://github.com/o/r /srv/app');
    expect(r.out).toBe("Cloning into '/srv/app'...\nfatal: could not create leading directories of '/srv/app/.git': Permission denied\n");
    expect(r.exit).toBe(128);
    expect(m.fs.exists('/srv/app/index.html')).toBe(false);
    expect(m.s.repos).toHaveLength(0);
    expect(gh.calls).toEqual([]);
    m.fs.chown('/srv/app', 1000, 1000, ROOT);
    expect((await run('git clone https://github.com/o/r /srv/app')).exit).toBe(0);
    expect(m.fs.stat('/srv/app/.git').uid).toBe(1000);
  });

  it('a missing repo asks for a Username, then says not found', async () => {
    const { run, tty, m } = await withGit();
    const r = await run('git clone https://github.com/o/missing', ['']);
    expect(tty.prompts.map((p) => p.prompt)).toContain("Username for 'https://github.com': ");
    expect(r.out).toContain("Cloning into 'missing'...\nUsername for 'https://github.com': \nremote: Repository not found.\nfatal: repository 'https://github.com/o/missing/' not found\n");
    expect(r.exit).toBe(128);
    expect(m.fs.exists('/root/missing')).toBe(false);
  });

  it('an SSH URL fails with publickey and a lab note', async () => {
    const { run, gh } = await withGit();
    const r = await run('git clone git@github.com:o/r.git');
    expect(r.out).toContain('git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n');
    expect(r.out).toMatch(/\[lab\] .*HTTPS/);
    expect(r.exit).toBe(128);
    expect(gh.calls).toEqual([]);
  });

  it('too large: a lab note with the limits, nothing written', async () => {
    const { run, m, gh } = await withGit();
    gh.refs['o/big@'] = { ok: false, error: 'too_large', files: 301, bytes: 1000 };
    const r = await run('git clone https://github.com/o/big');
    expect(r.out).toMatch(/\[lab\] .*300 files.*2 MB/);
    expect(r.exit).toBe(128);
    expect(m.fs.exists('/root/big')).toBe(false);
  });
});

describe('saving and restoring clones', () => {
  it('serialize → load → hydrateRepos restores unchanged files, keeps edits and deletions', async () => {
    const { run, m, gh } = await withGit();
    await run('git clone https://github.com/o/r');
    await run('echo edited > r/index.html && rm r/css/site.css && echo mine > r/notes.txt');
    const json = m.serialize();
    expect(json).not.toContain('echo hi'); // unchanged repo files are not saved
    expect(json).toContain('edited');
    const m2 = Machine.load(json, () => 0);
    expect(m2.fs.exists('/root/r/deploy.sh')).toBe(false);
    const failed = await m2.hydrateRepos(gh.fetchRepo);
    expect(failed).toEqual([]);
    expect(gh.calls.at(-1)).toBe(`o/r@${SHA1}`); // by commit, stable if the branch moved
    expect(m2.fs.readFile('/root/r/deploy.sh', ROOT)).toBe('#!/bin/sh\necho hi\n');
    expect(m2.fs.stat('/root/r/deploy.sh').mode).toBe(0o755);
    expect(m2.fs.readFile('/root/r/index.html', ROOT)).toBe('edited\n');
    expect(m2.fs.exists('/root/r/css/site.css')).toBe(false);
    expect(m2.fs.readFile('/root/r/notes.txt', ROOT)).toBe('mine\n');
    // A second round trip still knows the deletion.
    const m3 = Machine.load(m2.serialize(), () => 0);
    await m3.hydrateRepos(gh.fetchRepo);
    expect(m3.fs.exists('/root/r/css/site.css')).toBe(false);
    expect(m3.fs.exists('/root/r/logo.png')).toBe(true);
  });

  it('a repo that cannot be fetched is reported, its edited files kept', async () => {
    const { run, m } = await withGit();
    await run('git clone https://github.com/o/r && echo edited > r/index.html');
    const m2 = Machine.load(m.serialize(), () => 0);
    expect(await m2.hydrateRepos(async () => ({ ok: false, error: 'not_found' }))).toEqual(['o/r']);
    expect(m2.fs.readFile('/root/r/index.html', ROOT)).toBe('edited\n');
    expect(m2.fs.exists('/root/r/deploy.sh')).toBe(false);
    // Still nothing lost on the next save.
    expect(Machine.load(m2.serialize(), () => 0).fs.readFile('/root/r/index.html', ROOT)).toBe('edited\n');
  });

  it('chmod or mv of a repo file survives a round trip', async () => {
    const { run, m, gh } = await withGit();
    await run('git clone https://github.com/o/r && chmod 600 r/index.html && mv r/deploy.sh r/run.sh');
    const m2 = Machine.load(m.serialize(), () => 0);
    await m2.hydrateRepos(gh.fetchRepo);
    expect(m2.fs.stat('/root/r/index.html').mode).toBe(0o600);
    expect(m2.fs.readFile('/root/r/run.sh', ROOT)).toBe('#!/bin/sh\necho hi\n');
    expect(m2.fs.exists('/root/r/deploy.sh')).toBe(false);
  });
});

describe('git in a repo', () => {
  it('outside a repo', async () => {
    const { run } = await withGit();
    const r = await run('git status');
    expect(r.out).toBe('fatal: not a git repository (or any of the parent directories): .git\n');
    expect(r.exit).toBe(128);
  });

  it('status: clean, then modified / deleted / untracked', async () => {
    const { run } = await withGit();
    await run('git clone https://github.com/o/r && cd r');
    expect((await run('git status')).out).toBe("On branch main\nYour branch is up to date with 'origin/main'.\n\nnothing to commit, working tree clean\n");
    await run('echo x >> index.html && rm deploy.sh && mkdir -p extra && echo y > extra/a.txt && echo z > new.txt');
    const r = await run('git status');
    expect(r.out).toBe(`On branch main
Your branch is up to date with 'origin/main'.

Changes not staged for commit:
  (use "git add/rm <file>..." to update what will be committed)
  (use "git restore <file>..." to discard changes in working directory)
\tdeleted:    deploy.sh
\tmodified:   index.html

Untracked files:
  (use "git add <file>..." to include in what will be committed)
\textra/
\tnew.txt

no changes added to commit (use "git add" and/or "git commit -a")
`);
    expect((await run('cd css && git status --short')).out).toBe(' D ../deploy.sh\n M ../index.html\n?? ../extra/\n?? ../new.txt\n');
  });

  it('log --oneline -n shows the fetched commit and a note', async () => {
    const { run } = await withGit();
    await run('git clone https://github.com/o/r && cd r');
    const r = await run('git log --oneline -n 5');
    expect(r.out).toContain(`${SHA1.slice(0, 7)} (HEAD -> main, origin/main, origin/HEAD)`);
    expect(r.out).toMatch(/\[lab\] history not downloaded/);
  });

  it('remote -v, branch', async () => {
    const { run } = await withGit();
    await run('git clone https://github.com/o/r.git && cd r');
    expect((await run('git remote -v')).out).toBe('origin\thttps://github.com/o/r.git (fetch)\norigin\thttps://github.com/o/r.git (push)\n');
    expect((await run('git branch')).out).toBe('* main\n');
    expect((await run('git branch -a')).out).toBe('* main\n  remotes/origin/HEAD -> origin/main\n  remotes/origin/main\n');
  });

  it('pull: up to date, then fast-forward', async () => {
    const { run, m, gh } = await withGit();
    await run('git clone https://github.com/o/r && cd r');
    expect((await run('git pull')).out).toBe('Already up to date.\n');
    gh.refs['o/r@main'] = { sha: SHA2, ref: 'main', files: V2 };
    const r = await run('git pull');
    expect(r.exit).toBe(0);
    expect(r.out).toContain(`From https://github.com/o/r\n   ${SHA1.slice(0, 7)}..${SHA2.slice(0, 7)}  main       -> origin/main\nUpdating ${SHA1.slice(0, 7)}..${SHA2.slice(0, 7)}\nFast-forward\n`);
    expect(r.out).toContain(' about.html | 1 +\n index.html | 3 ++-\n 2 files changed, 3 insertions(+), 1 deletion(-)\n create mode 100644 about.html\n');
    expect(m.fs.readFile('/root/r/about.html', ROOT)).toBe('about\n');
    expect(m.s.repos[0].sha).toBe(SHA2);
    expect(m.fs.readFile('/root/r/.git/refs/heads/main', ROOT)).toBe(`${SHA2}\n`);
  });

  it('pull refuses to overwrite local changes', async () => {
    const { run, m, gh } = await withGit();
    await run('git clone https://github.com/o/r && cd r && echo mine > index.html');
    gh.refs['o/r@main'] = { sha: SHA2, ref: 'main', files: V2 };
    const r = await run('git pull');
    expect(r.out).toContain('error: Your local changes to the following files would be overwritten by merge:\n\tindex.html\nPlease commit your changes or stash them before you merge.\nAborting\n');
    expect(r.exit).toBe(1);
    expect(m.fs.readFile('/root/r/index.html', ROOT)).toBe('mine\n');
    expect(m.s.repos[0].sha).toBe(SHA1);
  });

  it('checkout / switch another branch re-fetches it', async () => {
    const { run, m } = await withGit();
    await run('git clone https://github.com/o/r && cd r');
    const r = await run('git checkout dev');
    expect(r.out).toBe("branch 'dev' set up to track 'origin/dev'.\nSwitched to a new branch 'dev'\n");
    expect(m.fs.readFile('/root/r/about.html', ROOT)).toBe('about\n');
    expect(m.s.repos[0]).toMatchObject({ ref: 'dev', sha: SHA2 });
    const back = await run('git switch main');
    expect(back.out).toBe("Switched to branch 'main'\nYour branch is up to date with 'origin/main'.\n");
    expect(m.fs.exists('/root/r/about.html')).toBe(false);
    expect((await run('git branch')).out).toBe('  dev\n* main\n');
    const bad = await run('git switch nope');
    expect(bad.out).toBe('fatal: invalid reference: nope\n');
    expect(bad.exit).toBe(128);
    expect((await run('git checkout nope')).out).toBe("error: pathspec 'nope' did not match any file(s) known to git\n");
  });

  it('dubious ownership: sudo git pull as root in a deploy-owned repo', async () => {
    const { run, m } = await withGit();
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    await run('git clone https://github.com/o/r /var/www/app && chown -R deploy:deploy /var/www/app && cd /var/www/app');
    const r = await run('sudo git pull');
    expect(r.out).toBe("fatal: detected dubious ownership in repository at '/var/www/app'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory /var/www/app\n");
    expect(r.exit).toBe(128);
    await run('git config --global --add safe.directory /var/www/app');
    expect(m.fs.readFile('/root/.gitconfig', ROOT)).toBe('[safe]\n\tdirectory = /var/www/app\n');
    expect((await run('git pull')).out).toBe('Already up to date.\n');
  });

  it('the owner can run sudo git (git trusts SUDO_UID)', async () => {
    const { run, m } = await withGit();
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    await run('usermod -aG sudo deploy && echo "deploy ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/deploy && chmod 440 /etc/sudoers.d/deploy');
    await run('git clone https://github.com/o/r /var/www/app && chown -R deploy:deploy /var/www/app');
    const r = await run('su deploy -c "cd /var/www/app && sudo git status"');
    expect(r.out).toContain('nothing to commit, working tree clean');
  });

  it('config --global user.name / user.email', async () => {
    const { run, m } = await withGit();
    await run('git config --global user.name "Jane Doe" && git config --global user.email jane@example.com');
    expect(m.fs.readFile('/root/.gitconfig', ROOT)).toBe('[user]\n\tname = Jane Doe\n\temail = jane@example.com\n');
    expect((await run('git config --global user.name')).out).toBe('Jane Doe\n');
    expect((await run('git config --global --list')).out).toBe('user.name=Jane Doe\nuser.email=jane@example.com\n');
    expect((await run('git config --global user.nope')).exit).toBe(1);
  });

  it('unsimulated and unknown subcommands', async () => {
    const { run } = await withGit();
    const r = await run('git push');
    expect(r.out).toMatch(/^\[lab\] /);
    expect(r.exit).toBe(1);
    const u = await run('git frobnicate');
    expect(u.out).toBe("git: 'frobnicate' is not a git command. See 'git --help'.\n");
    expect(u.exit).toBe(1);
  });
});
