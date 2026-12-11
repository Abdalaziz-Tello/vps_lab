// Accounts: whoami, id, groups, adduser/deluser, useradd/usermod/userdel, groupadd/groupdel,
// addgroup/delgroup, gpasswd, passwd, getent.
import type { Ctx } from '../types';
import { register } from '../shell/registry';
import { parseFlags } from '../core/flags';
import type { FlagSpec } from '../core/flags';
import {
  addGroup, addToGroup, addUser, checkPassword, getShadow, getUser, getUserById, groupNameOf, groupsOf, isValidUsername,
  listGroups, listUsers, removeFromGroup, renameUser, changeGroup, removeGroup, removeUser, setPassword, setShadowHash, setSupplementary, updatePasswd,
} from '../core/users';
import { fillStdin, flagProblems } from './util';
import { badPassword, gnuInvalid, isRoot, shadowInvalid, shellOf } from './session';

const fspec = (cmd: string, known: string, real: string, usage: string, extra: Partial<FlagSpec> = {}): FlagSpec =>
  ({ cmd, known, real, invalid: shadowInvalid(cmd, usage), ...extra });

// ---------- whoami / id / groups ----------

register('whoami', async (ctx) => {
  if (ctx.argv.length > 1) {
    const a = ctx.argv[1];
    ctx.err(a.startsWith('-') ? `whoami: ${a.startsWith('--') ? `unrecognized option '${a}'` : `invalid option -- '${a.slice(1, 2)}'`}\nTry 'whoami --help' for more information.\n`
      : `whoami: extra operand ‘${a}’\nTry 'whoami --help' for more information.\n`);
    return 1;
  }
  ctx.out(ctx.user + '\n');
  return 0;
}, { pkg: 'coreutils' });

const gname = (ctx: Ctx, gid: number) => groupNameOf(ctx.m.fs, gid);
const withName = (ctx: Ctx, gid: number) => {
  const n = gname(ctx, gid);
  return n ? `${gid}(${n})` : String(gid);
};

register('id', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), { cmd: 'id', known: 'ugGnr', real: 'ugGnrZaz', invalid: gnuInvalid('id') });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  let uid: number, gid: number, gids: number[], name: string;
  if (f.args.length) {
    const u = getUser(ctx.m.fs, f.args[0]) ?? (/^\d+$/.test(f.args[0]) ? getUserById(ctx.m.fs, Number(f.args[0])) : null);
    if (!u) { ctx.err(`id: ‘${f.args[0]}’: no such user\n`); return 1; }
    const gs = groupsOf(ctx.m.fs, u.name).map((n) => listGroups(ctx.m.fs).find((g) => g.name === n)!.gid);
    uid = u.uid; gid = u.gid; gids = gs.length ? gs : [u.gid]; name = u.name;
  } else {
    uid = ctx.cred.uid; gid = ctx.cred.gid; gids = ctx.cred.groups; name = ctx.user;
  }
  const names = f.flags.has('n');
  const one = (n: number, isUser: boolean) => (names ? (isUser ? name : gname(ctx, n) ?? String(n)) : String(n));
  if (f.flags.has('u')) { ctx.out(one(uid, true) + '\n'); return 0; }
  if (f.flags.has('g')) { ctx.out(one(gid, false) + '\n'); return 0; }
  if (f.flags.has('G')) { ctx.out(gids.map((g) => one(g, false)).join(' ') + '\n'); return 0; }
  ctx.out(`uid=${uid}(${name}) gid=${withName(ctx, gid)} groups=${gids.map((g) => withName(ctx, g)).join(',')}\n`);
  return 0;
}, { pkg: 'coreutils' });

register('groups', async (ctx) => {
  const args = ctx.argv.slice(1);
  if (!args.length) {
    ctx.out(ctx.cred.groups.map((g) => gname(ctx, g) ?? String(g)).join(' ') + '\n');
    return 0;
  }
  let st = 0;
  for (const u of args) {
    if (!getUser(ctx.m.fs, u)) { ctx.err(`groups: ‘${u}’: no such user\n`); st = 1; continue; }
    ctx.out(`${u} : ${groupsOf(ctx.m.fs, u).join(' ')}\n`);
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- passwords ----------

const ROOT_ONLY = (cmd: string, lock: string) => `${cmd}: Permission denied.\n${cmd}: cannot lock ${lock}; try again later.\n`;

/**
 * passwd's New password / Retype prompts. Returns the new password, or null after the failure
 * text was printed (the caller prints nothing more). `enforce`: ordinary users must satisfy the quality check.
 */
export async function readNewPassword(ctx: Ctx, o: { enforce: boolean; old?: string; tool?: string; piped?: string[] }): Promise<string | null> {
  const tool = o.tool ?? 'passwd';
  // Piped stdin (`printf 'pw\\npw\\n' | passwd`): the answers are the next input lines.
  const ask = async (prompt: string): Promise<string | null> => {
    if (!o.piped) return ctx.tty.readLine(prompt, { secret: true });
    ctx.out(prompt + '\n');
    return o.piped.shift() ?? null;
  };
  const fail = (first: string) => {
    ctx.err(`${first}${tool}: password unchanged\n`);
    return null;
  };
  for (let tries = 0; tries < 3; tries++) {
    const a = await ask('New password: ');
    if (a === null) return fail(`${tool}: Authentication token manipulation error\n`);
    ctx.secret(a);
    if (a === '') { ctx.out('No password has been supplied.\n'); continue; }
    const why = badPassword(a, o.old);
    if (why) {
      ctx.out(`BAD PASSWORD: ${why}\n`);
      if (o.enforce) continue;
    }
    const b = await ask('Retype new password: ');
    if (b === null) return fail(`${tool}: Authentication token manipulation error\n`);
    ctx.secret(b);
    if (a !== b) {
      ctx.err('Sorry, passwords do not match.\n');
      return fail(`${tool}: Authentication token manipulation error\n`);
    }
    return a;
  }
  return fail(`${tool}: Have exhausted maximum number of retries for service\n`);
}

const pwDate = (days: string) => {
  const d = new Date(Number(days) * 86_400_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};

register('passwd', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), fspec('passwd', 'lduS', 'lduSeinqrswxaAkNR', 'passwd [options] [LOGIN]', { long: ['lock', 'unlock', 'delete', 'status'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const target = f.args[0] ?? ctx.user;
  const fs = ctx.m.fs;
  const root = isRoot(ctx);
  const op = ['l', 'u', 'd', 'S'].find((x) => f.flags.has(x)) ?? [['lock', 'l'], ['unlock', 'u'], ['delete', 'd'], ['status', 'S']].find(([l]) => f.flags.has(l))?.[1];
  if (target !== ctx.user && !root) {
    ctx.err(`passwd: You may not view or modify password information for ${target}.\n`);
    return 1;
  }
  if (op && !root && op !== 'S') { ctx.err('passwd: Permission denied.\n'); return 1; }
  if (!getUser(fs, target)) { ctx.err(`passwd: user '${target}' does not exist\n`); return 1; }
  if (op === 'S') {
    const s = getShadow(fs, target);
    const st = !s || s.hash.startsWith('!') || s.hash.startsWith('*') ? 'L' : s.hash === '' ? 'NP' : 'P';
    ctx.out(`${target} ${st} ${s ? pwDate(s.lastChange) : '1970-01-01'} ${s?.min || 0} ${s?.max || 99999} ${s?.warn || 7} -1\n`);
    return 0;
  }
  if (op === 'l') { setShadowHash(fs, target, (h) => (h.startsWith('!') ? h : '!' + h)); ctx.out('passwd: password expiry information changed.\n'); return 0; }
  if (op === 'u') { setShadowHash(fs, target, (h) => (h.startsWith('!') && h.length > 1 ? h.slice(1) : h)); ctx.out('passwd: password expiry information changed.\n'); return 0; }
  if (op === 'd') { setShadowHash(fs, target, () => ''); ctx.out('passwd: password expiry information changed.\n'); return 0; }
  const piped = ctx.stdinTty ? undefined : ctx.stdin.split('\n').slice(0, ctx.stdin.endsWith('\n') ? -1 : undefined);
  let old: string | undefined;
  if (!root) {
    ctx.out(`Changing password for ${target}.\n`);
    const cur = piped ? (ctx.out('Current password: \n'), piped.shift() ?? null) : await ctx.tty.readLine('Current password: ', { secret: true });
    if (cur !== null) ctx.secret(cur);
    if (cur === null || !(await checkPassword(fs, target, cur))) {
      ctx.err('passwd: Authentication token manipulation error\npasswd: password unchanged\n');
      return 10;
    }
    old = cur;
  } else if (target !== ctx.user) {
    // root changing someone else's password: no "Changing password" line on Ubuntu
  }
  const pw = await readNewPassword(ctx, { enforce: !root, old, piped });
  if (pw === null) return 10;
  await setPassword(fs, target, pw);
  ctx.out('passwd: password updated successfully\n');
  return 0;
}, { pkg: 'passwd' });

register('chpasswd', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), fspec('chpasswd', '', 'ceMRs', 'chpasswd [options]', { realLong: ['crypt-method', 'encrypted', 'md5', 'root', 'sha-rounds'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!isRoot(ctx)) { ctx.err(ROOT_ONLY('chpasswd', '/etc/passwd')); return 1; }
  if (!(await fillStdin(ctx, true))) return 130;
  const fs = ctx.m.fs;
  const changes: [string, string][] = [];
  const rows = ctx.stdin.split('\n');
  if (rows[rows.length - 1] === '') rows.pop();
  for (const [i, row] of rows.entries()) {
    const c = row.indexOf(':');
    const fail = (msg: string) => { ctx.err(`chpasswd: line ${i + 1}: ${msg}\nchpasswd: error detected, changes ignored\n`); return 1; };
    if (c < 0) return fail('missing new password');
    const user = row.slice(0, c), pw = row.slice(c + 1);
    ctx.secret(pw);
    if (!getUser(fs, user)) return fail(`user '${user}' does not exist`);
    changes.push([user, pw]);
  }
  for (const [user, pw] of changes) {
    await setPassword(fs, user, pw);
  }
  return 0;
}, { pkg: 'passwd', path: '/usr/sbin/chpasswd' });

// ---------- adduser / deluser ----------

const GECOS_PROMPTS = ['Full Name', 'Room Number', 'Work Phone', 'Home Phone', 'Other'];

function gecosLine(parts: string[]): string {
  let s = parts.join(',');
  while (s.endsWith(',') && (s.match(/,/g)?.length ?? 0) > 3) s = s.slice(0, -1);
  return s;
}

const ADDUSER_USAGE = `adduser [--home DIR] [--shell SHELL] [--no-create-home] [--uid ID]
[--firstuid ID] [--lastuid ID] [--gecos GECOS] [--ingroup GROUP | --gid ID]
[--disabled-password] [--disabled-login] [--add_extra_groups]
[--encrypt-home] USER
   Add a normal user

adduser --system [--home DIR] [--shell SHELL] [--no-create-home] [--uid ID]
[--gecos GECOS] [--group | --ingroup GROUP | --gid ID] [--disabled-password]
[--disabled-login] [--add_extra_groups] USER
   Add a system user

adduser --group [--gid ID] GROUP
addgroup [--gid ID] GROUP
   Add a user group

addgroup --system [--gid ID] GROUP
   Add a system group

adduser USER GROUP
   Add an existing user to an existing group

general options:
  --quiet | -q      don't give process information to stdout
  --force-badname   allow usernames which do not match the
                    NAME_REGEX[_SYSTEM] configuration variable
  --extrausers      uses extra users as the database
  --help | -h       usage message
  --version | -v    version number and copyright
  --conf | -c FILE  use FILE as configuration file
`;

const BAD_NAME = 'fatal: Please enter a username matching the regular expression\nconfigured via the NAME_REGEX configuration variable.  Use the `--allow-bad-names\'\noption to relax this check or reconfigure NAME_REGEX\nin configuration.\n';

register('adduser', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), {
    cmd: 'adduser', known: 'q', real: 'qhvc',
    long: ['disabled-password', 'disabled-login', 'system', 'quiet', 'allow-bad-names', 'force-badname', 'no-create-home', 'group', 'add_extra_groups', 'add-extra-groups'],
    longWithValue: ['gecos', 'comment', 'shell', 'home', 'ingroup', 'uid', 'gid'],
    realLong: ['firstuid', 'lastuid', 'encrypt-home', 'extrausers', 'conf', 'help', 'version'],
    invalid: (fl) => `adduser: Unknown option: ${fl.replace(/^-+/, '')}\n${ADDUSER_USAGE.trimEnd()}`,
  });
  if (f.error) { ctx.err(f.error + '\n'); return 1; }
  for (const n of f.notes) ctx.note(n);
  const fs = ctx.m.fs;
  const quiet = f.flags.has('quiet') || f.flags.has('q');
  const info = (s: string) => { if (!quiet) ctx.out(`info: ${s}\n`); };
  if (!f.args.length) { ctx.err('fatal: Only one or two names allowed.\n'); return 1; }
  if (f.args.length > 2) { ctx.err('fatal: Only one or two names allowed.\n'); return 1; }
  if (!isRoot(ctx)) { ctx.err('fatal: Only root may add a user or group to the system.\n'); return 1; }

  // adduser USER GROUP
  if (f.args.length === 2) {
    const [user, group] = f.args;
    if (!getUser(fs, user)) { ctx.err(`fatal: The user \`${user}' does not exist.\n`); return 1; }
    if (!listGroups(fs).some((g) => g.name === group)) { ctx.err(`fatal: The group \`${group}' does not exist.\n`); return 1; }
    if (groupsOf(fs, user).includes(group)) { info(`The user \`${user}' is already a member of \`${group}'.`); return 0; }
    info(`Adding user \`${user}' to group \`${group}' ...`);
    addToGroup(fs, user, group);
    return 0;
  }
  const name = f.args[0];
  if (f.flags.has('group')) {
    if (!f.flags.has('system')) {
      if (addGroup(fs, name, { gid: f.values.gid ? Number(f.values.gid) : undefined }) === null) { ctx.err(`fatal: The group \`${name}' already exists.\n`); return 1; }
      info(`Adding group \`${name}' (GID ${listGroups(fs).find((g) => g.name === name)!.gid}) ...`);
      info('Done.');
      return 0;
    }
  }
  const system = f.flags.has('system');
  if (getUser(fs, name)) { ctx.err(`fatal: The user \`${name}' already exists.\n`); return 1; }
  const bad = !isValidUsername(name) && !f.flags.has('allow-bad-names') && !f.flags.has('force-badname');
  if (bad) { ctx.err(BAD_NAME); return 1; }
  const ingroup = f.values.ingroup;
  if (!ingroup && listGroups(fs).some((g) => g.name === name)) { ctx.err(`fatal: The group \`${name}' already exists.\n`); return 1; }
  if (ingroup && !listGroups(fs).some((g) => g.name === ingroup)) { ctx.err(`fatal: The group \`${ingroup}' does not exist.\n`); return 1; }
  const home = f.values.home ?? `/home/${name}`;
  const shell = f.values.shell ?? (system ? '/usr/sbin/nologin' : '/bin/bash');
  const lo = system ? 100 : 1000;
  const hi = system ? 999 : 59999;
  info(`Adding ${system ? 'system ' : ''}user \`${name}' ...`);
  info(`Selecting UID${system ? '' : '/GID'} from range ${lo} to ${hi} ...`);
  const createHome = !f.flags.has('no-create-home') && (!system || !!f.values.home);
  const entry = addUser(fs, {
    name, home, createHome,
    shell, system, uid: f.values.uid ? Number(f.values.uid) : undefined, group: ingroup, gecos: system ? '' : ',,,',
  });
  if (!ingroup) info(`Adding new group \`${name}' (${entry.gid}) ...`);
  info(`Adding new user \`${name}' (${entry.uid}) with group \`${ingroup ?? name} (${entry.gid})' ...`);
  if (createHome) {
    info(`Creating home directory \`${home}' ...`);
    info("Copying files from `/etc/skel' ...");
  } else info(`Not creating home directory \`${home}'.`);
  if (!f.flags.has('disabled-password') && !f.flags.has('disabled-login') && !system) {
    for (;;) {
      const pw = await readNewPassword(ctx, { enforce: false });
      if (pw !== null) { await setPassword(fs, name, pw); ctx.out('passwd: password updated successfully\n'); break; }
      const again = await ctx.tty.readLine('Try again? [y/N] ');
      if (again === null || !/^y/i.test(again.trim())) break; // account stays, password locked
    }
  }
  const comment = f.values.gecos ?? f.values.comment;
  if (system) {
    if (comment !== undefined) updatePasswd(fs, name, { gecos: comment });
  } else if (comment !== undefined) {
    updatePasswd(fs, name, { gecos: comment });
  } else {
    ctx.out(`Changing the user information for ${name}\nEnter the new value, or press ENTER for the default\n`);
    for (;;) {
      const parts: string[] = [];
      for (const p of GECOS_PROMPTS) parts.push((await ctx.tty.readLine(`\t${p} []: `)) ?? '');
      const ok = await ctx.tty.readLine('Is the information correct? [Y/n] ');
      if (ok === null || !/^n/i.test(ok.trim())) { updatePasswd(fs, name, { gecos: gecosLine(parts) }); break; }
    }
  }
  if (!system && !ingroup) {
    info(`Adding new user \`${name}' to supplemental / extra groups \`users' ...`);
    info(`Adding user \`${name}' to group \`users' ...`);
    addToGroup(fs, name, 'users');
  }
  return 0;
}, { pkg: 'adduser', path: '/usr/sbin/adduser' });

register('addgroup', async (ctx) => {
  if (!isRoot(ctx)) { ctx.err('fatal: Only root may add a user or group to the system.\n'); return 1; }
  const args = ctx.argv.slice(1).filter((a) => !a.startsWith('-'));
  if (args.length !== 1) { ctx.err('fatal: Only one or two names allowed.\n'); return 1; }
  const g = addGroup(ctx.m.fs, args[0], { system: ctx.argv.includes('--system') });
  if (!g) { ctx.err(`fatal: The group \`${args[0]}' already exists.\n`); return 1; }
  ctx.out(`info: Adding group \`${g.name}' (GID ${g.gid}) ...\ninfo: Done.\n`);
  return 0;
}, { pkg: 'adduser', path: '/usr/sbin/addgroup' });

function deleteHome(ctx: Ctx, home: string): boolean {
  try { removeTree(ctx, home); return true; } catch { return false; }
}

function removeTree(ctx: Ctx, path: string): void {
  const fs = ctx.m.fs;
  const root = { uid: 0, gid: 0, groups: [0] };
  const n = fs.lstat(path);
  if (n.kind === 'dir') for (const c of fs.readdir(path, root)) removeTree(ctx, `${path}/${c}`);
  if (n.kind === 'dir') fs.rmdir(path, root); else fs.unlink(path, root);
}

register('deluser', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), {
    cmd: 'deluser', known: 'q', real: 'qhv',
    long: ['remove-home', 'remove-all-files', 'system', 'quiet', 'group', 'only-if-empty'],
    realLong: ['backup', 'backup-to', 'conf', 'help', 'version'],
    invalid: (fl) => `deluser: Unknown option: ${fl.replace(/^-+/, '')}`,
  });
  if (f.error) { ctx.err(f.error + '\n'); return 1; }
  for (const n of f.notes) ctx.note(n);
  const fs = ctx.m.fs;
  if (!isRoot(ctx)) { ctx.err('fatal: Only root may remove a user or group from the system.\n'); return 1; }
  if (!f.args.length || f.args.length > 2) { ctx.err('fatal: Only one or two names allowed.\n'); return 1; }
  const info = (s: string) => { if (!f.flags.has('quiet')) ctx.out(`info: ${s}\n`); };
  if (f.args.length === 2) {
    const [user, group] = f.args;
    if (!getUser(fs, user)) { ctx.err(`fatal: The user \`${user}' does not exist.\n`); return 1; }
    if (!listGroups(fs).some((g) => g.name === group)) { ctx.err(`fatal: The group \`${group}' does not exist.\n`); return 1; }
    if (!groupsOf(fs, user).includes(group)) { ctx.err(`fatal: The user \`${user}' is not a member of group \`${group}'.\n`); return 1; }
    info(`Removing user \`${user}' from group \`${group}' ...`);
    removeFromGroup(fs, user, group);
    return 0;
  }
  const name = f.args[0];
  if (f.flags.has('group')) {
    if (!listGroups(fs).some((g) => g.name === name)) { ctx.err(`fatal: The group \`${name}' does not exist.\n`); return 1; }
    info(`Removing group \`${name}' ...`);
    removeGroup(fs, name);
    return 0;
  }
  const u = getUser(fs, name);
  if (!u) { ctx.err(`fatal: The user \`${name}' does not exist.\n`); return 1; }
  if (u.uid === 0) { ctx.err('fatal: You may not remove the user from the system root.\n'); return 1; }
  if (shellOf(ctx).frames.some((fr) => fr.user === name)) {
    ctx.err(`userdel: user ${name} is currently used by process ${shellOf(ctx).frames.find((fr) => fr.user === name)!.pid}\nfatal: \`/usr/sbin/userdel ${name}' returned error code 8. Exiting.\n`);
    return 1;
  }
  if (f.flags.has('remove-home') || f.flags.has('remove-all-files')) {
    info('Looking for files to backup/remove ...');
    info('Removing files ...');
    deleteHome(ctx, u.home);
    info('Removing crontab ...');
  }
  info(`Removing user \`${name}' ...`);
  removeUser(fs, name);
  return 0;
}, { pkg: 'adduser', path: '/usr/sbin/deluser' });

register('delgroup', async (ctx) => {
  if (!isRoot(ctx)) { ctx.err('fatal: Only root may remove a user or group from the system.\n'); return 1; }
  const args = ctx.argv.slice(1).filter((a) => !a.startsWith('-'));
  if (args.length !== 1) { ctx.err('fatal: Only one or two names allowed.\n'); return 1; }
  if (!removeGroup(ctx.m.fs, args[0])) { ctx.err(`fatal: The group \`${args[0]}' does not exist.\n`); return 1; }
  ctx.out(`info: Removing group \`${args[0]}' ...\n`);
  return 0;
}, { pkg: 'adduser', path: '/usr/sbin/delgroup' });

// ---------- useradd / usermod / userdel / groupadd / groupdel / gpasswd ----------

const USERADD_USAGE = 'useradd [options] LOGIN\n       useradd -D\n       useradd -D [options]';
const USERMOD_USAGE = 'usermod [options] LOGIN';

register('useradd', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), fspec('useradd', 'mMrUN', 'mMrUNDo', USERADD_USAGE, {
    withValue: 'sGgudcp', realWithValue: 'ekfbKkZ', long: ['create-home', 'no-create-home', 'system', 'user-group', 'no-user-group'],
    longWithValue: ['shell', 'groups', 'gid', 'uid', 'home-dir', 'comment', 'password'],
  }));
  if (f.error) { ctx.err(f.error + '\n'); return 2; }
  for (const n of f.notes) ctx.note(n);
  if (!f.args.length) { ctx.err(`Usage: ${USERADD_USAGE}\n`); return 2; }
  const fs = ctx.m.fs;
  if (!isRoot(ctx)) { ctx.err(ROOT_ONLY('useradd', '/etc/passwd')); return 1; }
  const name = f.args[0];
  if (!isValidUsername(name) && !/^[a-z_][a-z0-9_-]*\$?$/.test(name)) { ctx.err(`useradd: invalid user name '${name}'\n`); return 3; }
  if (getUser(fs, name)) { ctx.err(`useradd: user '${name}' already exists\n`); return 9; }
  const extra = (f.values.G ?? f.values.groups ?? '').split(',').filter(Boolean);
  for (const g of extra) {
    if (!listGroups(fs).some((x) => x.name === g)) { ctx.err(`useradd: group '${g}' does not exist\n`); return 6; }
  }
  const primary = f.values.g ?? f.values.gid;
  if (primary && !listGroups(fs).some((x) => x.name === primary || String(x.gid) === primary)) {
    ctx.err(`useradd: group '${primary}' does not exist\n`);
    return 6;
  }
  const uid = f.values.u ?? f.values.uid;
  if (uid && getUserById(fs, Number(uid))) { ctx.err(`useradd: UID ${uid} is not unique\n`); return 4; }
  const system = f.flags.has('r') || f.flags.has('system');
  const home = f.values.d ?? f.values['home-dir'] ?? `/home/${name}`;
  addUser(fs, {
    name, home, system, shell: f.values.s ?? f.values.shell ?? '/bin/sh',
    createHome: (f.flags.has('m') || f.flags.has('create-home')) && !f.flags.has('M'),
    gecos: f.values.c ?? f.values.comment ?? '', uid: uid ? Number(uid) : undefined,
    group: primary ? listGroups(fs).find((x) => x.name === primary || String(x.gid) === primary)?.name : undefined,
    homeMode: 0o700,
  });
  for (const g of extra) addToGroup(fs, name, g);
  // -p takes an already encrypted password and stores it as given
  const hash = f.values.p ?? f.values.password;
  if (hash !== undefined) setShadowHash(fs, name, () => hash);
  return 0;
}, { pkg: 'passwd', path: '/usr/sbin/useradd' });

register('usermod', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), fspec('usermod', 'aLUm', 'aLUmo', USERMOD_USAGE, {
    withValue: 'Gsdcpl', realWithValue: 'ugef', long: ['append', 'lock', 'unlock', 'move-home'],
    longWithValue: ['groups', 'shell', 'home', 'comment', 'password', 'login'],
  }));
  if (f.error) { ctx.err(f.error + '\n'); return 2; }
  for (const n of f.notes) ctx.note(n);
  if (!f.args.length) { ctx.err(`Usage: ${USERMOD_USAGE}\n`); return 2; }
  const fs = ctx.m.fs;
  const append = f.flags.has('a') || f.flags.has('append');
  const groupsArg = f.values.G ?? f.values.groups;
  if (append && groupsArg === undefined) { ctx.err('usermod: -a flag is only allowed with the -G flag\n'); return 2; }
  const home = f.values.d ?? f.values.home;
  const move = f.flags.has('m') || f.flags.has('move-home');
  if (move && home === undefined) { ctx.err('usermod: -m flag is only allowed with the -d flag\n'); return 2; }
  if (!isRoot(ctx)) { ctx.err(ROOT_ONLY('usermod', '/etc/passwd')); return 1; }
  const name = f.args[0];
  const u = getUser(fs, name);
  if (!u) { ctx.err(`usermod: user '${name}' does not exist\n`); return 6; }
  const names = (groupsArg ?? '').split(',').filter(Boolean);
  for (const g of names) {
    if (!listGroups(fs).some((x) => x.name === g)) { ctx.err(`usermod: group '${g}' does not exist\n`); return 6; }
  }
  const login = f.values.l ?? f.values.login;
  if (login !== undefined && login !== name) {
    if (!isValidUsername(login) && !/^[a-z_][a-z0-9_-]*\$?$/.test(login)) { ctx.err(`usermod: invalid user name '${login}'\n`); return 3; }
    if (getUser(fs, login)) { ctx.err(`usermod: user '${login}' already exists\n`); return 9; }
  }
  // a user with a shell open in this session (su - them, or they ran sudo) has running processes
  if (login !== undefined && login !== name && ctx.m.s.session.stack.some((e) => e.user === name)) {
    ctx.err(`usermod: user ${name} is currently used by process ${1100 + u.uid % 900}\n`);
    return 8;
  }
  if (home !== undefined && move && home !== u.home && fs.exists(home)) { ctx.err(`usermod: directory ${home} exists\n`); return 12; }
  if (groupsArg !== undefined) {
    if (append) for (const g of names) addToGroup(fs, name, g);
    else setSupplementary(fs, name, names);
  }
  const shell = f.values.s ?? f.values.shell;
  if (shell !== undefined) updatePasswd(fs, name, { shell });
  const comment = f.values.c ?? f.values.comment;
  if (comment !== undefined) updatePasswd(fs, name, { gecos: comment });
  if (home !== undefined) {
    updatePasswd(fs, name, { home });
    if (move && home !== u.home && fs.exists(u.home)) {
      try { fs.rename(u.home, home, { uid: 0, gid: 0, groups: [0] }); } catch { /* destination odd: leave it */ }
    }
  }
  const hash = f.values.p ?? f.values.password;
  if (hash !== undefined) setShadowHash(fs, name, () => hash);
  if (f.flags.has('L') || f.flags.has('lock')) setShadowHash(fs, name, (h) => (h.startsWith('!') ? h : '!' + h));
  if (f.flags.has('U') || f.flags.has('unlock')) setShadowHash(fs, name, (h) => (h.startsWith('!') && h.length > 1 ? h.slice(1) : h));
  if (login !== undefined && login !== name) renameUser(fs, name, login);
  return 0;
}, { pkg: 'passwd', path: '/usr/sbin/usermod' });

register('userdel', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), fspec('userdel', 'rf', 'rfZ', 'userdel [options] LOGIN', { long: ['remove', 'force'] }));
  if (f.error) { ctx.err(f.error + '\n'); return 2; }
  for (const n of f.notes) ctx.note(n);
  if (!f.args.length) { ctx.err('Usage: userdel [options] LOGIN\n'); return 2; }
  const fs = ctx.m.fs;
  if (!isRoot(ctx)) { ctx.err(ROOT_ONLY('userdel', '/etc/passwd')); return 1; }
  const name = f.args[0];
  const u = getUser(fs, name);
  if (!u) { ctx.err(`userdel: user '${name}' does not exist\n`); return 6; }
  const force = f.flags.has('f') || f.flags.has('force');
  const used = shellOf(ctx).frames.find((fr) => fr.user === name);
  if (used && !force) { ctx.err(`userdel: user ${name} is currently used by process ${used.pid}\n`); return 8; }
  if (f.flags.has('r') || f.flags.has('remove')) {
    if (fs.exists(`/var/mail/${name}`)) { try { fs.unlink(`/var/mail/${name}`, { uid: 0, gid: 0, groups: [0] }); } catch { /* ignore */ } }
    else ctx.err(`userdel: ${name} mail spool (/var/mail/${name}) not found\n`);
    if (fs.exists(u.home)) deleteHome(ctx, u.home);
    else ctx.err(`userdel: ${name} home directory (${u.home}) not found\n`);
  }
  removeUser(fs, name);
  return 0;
}, { pkg: 'passwd', path: '/usr/sbin/userdel' });

register('groupadd', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), fspec('groupadd', 'rf', 'rfop', 'groupadd [options] GROUP', { withValue: 'g', long: ['system', 'force'], longWithValue: ['gid'] }));
  if (f.error) { ctx.err(f.error + '\n'); return 2; }
  if (!f.args.length) { ctx.err('Usage: groupadd [options] GROUP\n'); return 2; }
  if (!isRoot(ctx)) { ctx.err(ROOT_ONLY('groupadd', '/etc/group')); return 1; }
  const gid = f.values.g ?? f.values.gid;
  if (!/^[a-z_][a-z0-9_-]*\$?$/.test(f.args[0])) { ctx.err(`groupadd: '${f.args[0]}' is not a valid group name\n`); return 3; }
  if (listGroups(ctx.m.fs).some((g) => g.name === f.args[0])) { ctx.err(`groupadd: group '${f.args[0]}' already exists\n`); return 9; }
  if (gid && listGroups(ctx.m.fs).some((g) => String(g.gid) === gid)) { ctx.err(`groupadd: GID '${gid}' already exists\n`); return 4; }
  addGroup(ctx.m.fs, f.args[0], { gid: gid ? Number(gid) : undefined, system: f.flags.has('r') || f.flags.has('system') });
  return 0;
}, { pkg: 'passwd', path: '/usr/sbin/groupadd' });

const GROUPMOD_USAGE = 'Usage: groupmod [options] GROUP\n\nOptions:\n  -g, --gid GID                 change the group ID to GID\n  -h, --help                    display this help message and exit\n  -n, --new-name NEW_GROUP      change the name to NEW_GROUP\n  -o, --non-unique              allow to use a duplicate (non-unique) GID\n  -p, --password PASSWORD       change the password to this (encrypted)\n                                PASSWORD\n  -P, --prefix PREFIX_DIR       prefix directory where are located the /etc/* files\n\n';
register('groupmod', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), fspec('groupmod', 'o', 'oh', 'groupmod [options] GROUP', { withValue: 'gn', realWithValue: 'pP', long: ['non-unique'], longWithValue: ['gid', 'new-name'] }));
  if (f.error) { ctx.err(f.error + '\n'); return 2; }
  for (const n of f.notes) ctx.note(n);
  if (f.args.length !== 1) { ctx.err(GROUPMOD_USAGE); return 2; }
  if (!isRoot(ctx)) { ctx.err(ROOT_ONLY('groupmod', '/etc/group')); return 10; }
  const fs = ctx.m.fs;
  const name = f.args[0];
  const groups = listGroups(fs);
  if (!groups.some((g) => g.name === name)) { ctx.err(`groupmod: group '${name}' does not exist\n`); return 6; }
  const neu = f.values.n ?? f.values['new-name'];
  const gid = f.values.g ?? f.values.gid;
  if (neu !== undefined && neu !== name) {
    if (!/^[a-z_][a-z0-9_-]*\$?$/.test(neu)) { ctx.err(`groupmod: invalid group name '${neu}'\n`); return 3; }
    if (groups.some((g) => g.name === neu)) { ctx.err(`groupmod: group '${neu}' already exists\n`); return 9; }
  }
  if (gid !== undefined) {
    if (!/^\d+$/.test(gid)) { ctx.err(`groupmod: invalid group ID '${gid}'\n`); return 3; }
    if (!f.flags.has('o') && groups.some((g) => String(g.gid) === gid && g.name !== name)) { ctx.err(`groupmod: GID '${gid}' already exists\n`); return 4; }
  }
  changeGroup(fs, name, { name: neu, gid: gid === undefined ? undefined : Number(gid) });
  return 0;
}, { pkg: 'passwd', path: '/usr/sbin/groupmod' });

register('groupdel', async (ctx) => {
  if (ctx.argv.length < 2) { ctx.err('Usage: groupdel [options] GROUP\n'); return 2; }
  if (!isRoot(ctx)) { ctx.err(ROOT_ONLY('groupdel', '/etc/group')); return 1; }
  const name = ctx.argv[ctx.argv.length - 1];
  const g = listGroups(ctx.m.fs).find((x) => x.name === name);
  if (!g) { ctx.err(`groupdel: group '${name}' does not exist\n`); return 6; }
  const owner = listUsers(ctx.m.fs).find((u) => u.gid === g.gid);
  if (owner) { ctx.err(`groupdel: cannot remove the primary group of user '${owner.name}'\n`); return 8; }
  removeGroup(ctx.m.fs, name);
  return 0;
}, { pkg: 'passwd', path: '/usr/sbin/groupdel' });

register('gpasswd', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), fspec('gpasswd', '', 'rRAMadQ', 'gpasswd [option] GROUP', { withValue: 'ad' }));
  if (f.error) { ctx.err(f.error + '\n'); return 2; }
  const add = f.values.a;
  const del = f.values.d;
  const group = f.args[0];
  if (!group || (add === undefined && del === undefined)) { ctx.err('Usage: gpasswd [option] GROUP\n'); return 2; }
  const fs = ctx.m.fs;
  if (!isRoot(ctx)) { ctx.err('gpasswd: Permission denied.\n'); return 1; }
  if (!listGroups(fs).some((g) => g.name === group)) { ctx.err(`gpasswd: group '${group}' does not exist\n`); return 3; }
  const user = (add ?? del)!;
  if (!getUser(fs, user)) { ctx.err(`gpasswd: user '${user}' does not exist\n`); return 3; }
  if (add !== undefined) {
    addToGroup(fs, user, group);
    ctx.out(`Adding user ${user} to group ${group}\n`);
  } else {
    if (!listGroups(fs).find((g) => g.name === group)!.members.includes(user)) { ctx.err(`gpasswd: user '${user}' is not a member of '${group}'\n`); return 3; }
    removeFromGroup(fs, user, group);
    ctx.out(`Removing user ${user} from group ${group}\n`);
  }
  return 0;
}, { pkg: 'passwd' });

register('getent', async (ctx) => {
  const [, db, key] = ctx.argv;
  if (!db) { ctx.err('Usage: getent [OPTION...] database [key ...]\n'); return 1; }
  const fs = ctx.m.fs;
  if (db === 'passwd') {
    const us = key ? listUsers(fs).filter((u) => u.name === key || String(u.uid) === key) : listUsers(fs);
    for (const u of us) ctx.out(`${u.name}:x:${u.uid}:${u.gid}:${u.gecos}:${u.home}:${u.shell}\n`);
    return key && !us.length ? 2 : 0;
  }
  if (db === 'group') {
    const gs = key ? listGroups(fs).filter((g) => g.name === key || String(g.gid) === key) : listGroups(fs);
    for (const g of gs) ctx.out(`${g.name}:x:${g.gid}:${g.members.join(',')}\n`);
    return key && !gs.length ? 2 : 0;
  }
  ctx.err(`Unknown database: ${db}\nTry \`getent --help' or \`getent --usage' for more information.\n`);
  return 1;
}, { pkg: 'libc-bin' });
