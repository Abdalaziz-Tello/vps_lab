// man: short pages from one map. Later tasks add entries with addManPage().
import { register } from '../shell/registry';

export interface ManPage {
  section: string;
  /** Name shown in the header, defaults to the page name. */
  title?: string;
  summary: string;
  synopsis: string;
  description: string;
  options?: [string, string][];
}

const pages = new Map<string, ManPage>();

export function addManPage(name: string, page: ManPage): void { pages.set(name, page); }

const SECTION_NAMES: Record<string, string> = { '1': 'User Commands', '5': 'File Formats Manual', '8': 'System Administration' };

function render(name: string, p: ManPage): string {
  const title = (p.title ?? name).toUpperCase();
  const mid = SECTION_NAMES[p.section] ?? 'Manual';
  const left = `${title}(${p.section})`;
  const gap = Math.max(2, 78 - left.length * 2 - mid.length);
  const head = left + ' '.repeat(Math.floor(gap / 2)) + mid + ' '.repeat(Math.ceil(gap / 2)) + left;
  const indent = (t: string) => t.split('\n').map((l) => (l ? `       ${l}` : '')).join('\n');
  const opts = (p.options ?? []).map(([o, d]) => `       ${o}\n              ${d}`).join('\n\n');
  let out = `${head}\n\nNAME\n${indent(`${name} - ${p.summary}`)}\n\nSYNOPSIS\n${indent(p.synopsis)}\n\nDESCRIPTION\n${indent(p.description)}\n`;
  if (opts) out += `\n${opts}\n`;
  return out;
}

const P = (name: string, section: string, summary: string, synopsis: string, description: string, options?: [string, string][]) =>
  addManPage(name, { section, summary, synopsis, description, options });

P('ls', '1', 'list directory contents', 'ls [OPTION]... [FILE]...', 'List information about the FILEs (the current directory by default).', [['-a, --all', 'do not ignore entries starting with .'], ['-l', 'use a long listing format'], ['-h, --human-readable', 'with -l, print sizes like 1K 234M 2G'], ['-R, --recursive', 'list subdirectories recursively']]);
P('cat', '1', 'concatenate files and print on the standard output', 'cat [OPTION]... [FILE]...', 'Concatenate FILE(s) to standard output. With no FILE, or when FILE is -, read standard input.', [['-n, --number', 'number all output lines']]);
P('cp', '1', 'copy files and directories', 'cp [OPTION]... SOURCE DEST\ncp [OPTION]... SOURCE... DIRECTORY', 'Copy SOURCE to DEST, or multiple SOURCE(s) to DIRECTORY.', [['-r, -R, --recursive', 'copy directories recursively'], ['-v, --verbose', 'explain what is being done']]);
P('mv', '1', 'move (rename) files', 'mv [OPTION]... SOURCE DEST', 'Rename SOURCE to DEST, or move SOURCE(s) to DIRECTORY.');
P('rm', '1', 'remove files or directories', 'rm [OPTION]... [FILE]...', 'rm removes each specified file. By default, it does not remove directories.', [['-r, -R, --recursive', 'remove directories and their contents recursively'], ['-f, --force', 'ignore nonexistent files and arguments, never prompt']]);
P('mkdir', '1', 'make directories', 'mkdir [OPTION]... DIRECTORY...', 'Create the DIRECTORY(ies), if they do not already exist.', [['-p, --parents', 'no error if existing, make parent directories as needed'], ['-m, --mode=MODE', 'set file mode (as in chmod)']]);
P('chmod', '1', 'change file mode bits', 'chmod [OPTION]... MODE[,MODE]... FILE...\nchmod [OPTION]... OCTAL-MODE FILE...', 'chmod changes the file mode bits of each given file according to mode, which can be either a symbolic representation of changes to make, or an octal number.', [['-R, --recursive', 'change files and directories recursively'], ['-v, --verbose', 'output a diagnostic for every file processed']]);
P('chown', '1', 'change file owner and group', 'chown [OPTION]... [OWNER][:[GROUP]] FILE...', 'chown changes the user and/or group ownership of each given file.', [['-R, --recursive', 'operate on files and directories recursively']]);
P('grep', '1', 'print lines that match patterns', 'grep [OPTION...] PATTERNS [FILE...]', 'grep searches for PATTERNS in each FILE and prints each line that matches.', [['-i', 'ignore case distinctions'], ['-r', 'read all files under each directory, recursively'], ['-n', 'prefix each line of output with the line number'], ['-v', 'invert the sense of matching']]);
P('find', '1', 'search for files in a directory hierarchy', 'find [-H] [-L] [-P] [path...] [expression]', 'find searches the directory tree rooted at each given starting-point by evaluating the given expression.');
P('tar', '1', 'an archiving utility', 'tar [OPTION...] [FILE]...', 'GNU tar saves many files together into a single tape or disk archive, and can restore individual files from the archive.', [['-c', 'create a new archive'], ['-x', 'extract files from an archive'], ['-z', 'filter the archive through gzip'], ['-f ARCHIVE', 'use archive file ARCHIVE']]);
P('sudo', '8', 'execute a command as another user', 'sudo -h | -K | -k | -V\nsudo [-u user] [-i | -s] [command [arg ...]]', 'sudo allows a permitted user to execute a command as the superuser or another user, as specified by the security policy in /etc/sudoers.', [['-i, --login', 'run the shell specified by the target user as a login shell'], ['-u user', 'run the command as a user other than root'], ['-l, --list', 'list the allowed (and forbidden) commands for the invoking user']]);
P('su', '1', 'change user ID or become superuser', 'su [options] [-] [user [argument...]]', 'su allows commands to be run with a substitute user and group ID. With - (or -l), start a login shell.');
P('adduser', '8', 'add or manipulate users or groups', 'adduser [options] user\nadduser [options] user group', 'adduser creates a new user with a home directory, a group of the same name and asks for a password. With two names it adds an existing user to an existing group.');
P('useradd', '8', 'create a new user or update default new user information', 'useradd [options] LOGIN', 'useradd is a low level utility for adding users. On Debian and Ubuntu, administrators should usually use adduser instead.', [['-m, --create-home', 'create the user\'s home directory'], ['-s, --shell SHELL', 'login shell of the new account'], ['-G, --groups GROUPS', 'list of supplementary groups of the new account']]);
P('usermod', '8', 'modify a user account', 'usermod [options] LOGIN', 'The usermod command modifies the system account files to reflect the changes that are specified on the command line.', [['-a, --append', 'add the user to the supplementary group(s). Use only with the -G option'], ['-G, --groups GROUPS', 'a list of supplementary groups; without -a the user is removed from all other groups'], ['-s, --shell SHELL', 'the name of the user\'s new login shell']]);
P('userdel', '8', 'delete a user account and related files', 'userdel [options] LOGIN', 'The userdel command modifies the system account files, deleting all entries that refer to the user name LOGIN.', [['-r, --remove', 'files in the user\'s home directory will be removed along with the home directory itself']]);
P('passwd', '1', 'change user password', 'passwd [options] [LOGIN]', 'The passwd command changes passwords for user accounts.', [['-l, --lock', 'lock the password of the named account'], ['-u, --unlock', 'unlock the password of the named account']]);
P('ssh', '1', 'OpenSSH remote login client', 'ssh [-p port] [-i identity_file] [user@]hostname [command]', 'ssh connects and logs into the specified hostname.');
P('systemctl', '1', 'control the systemd system and service manager', 'systemctl [OPTIONS...] COMMAND [UNIT...]', 'systemctl may be used to introspect and control the state of the systemd system and service manager.');
P('nano', '1', 'Nano\'s ANOther editor, inspired by Pico', 'nano [OPTIONS] [[+LINE[,COLUMN]] FILE]...', 'nano is a small, free and friendly editor. Ctrl+O writes the file out, Ctrl+X exits.');
P('apt', '8', 'command-line interface', 'apt [options] command', 'apt provides a high-level commandline interface for the package management system.');
P('ps', '1', 'report a snapshot of the current processes', 'ps [options]', 'ps displays information about a selection of the active processes.', [['aux', 'all processes with user-oriented format'], ['-ef', 'all processes, full format']]);
P('kill', '1', 'send a signal to a process', 'kill [-signal|-s signal|-p] [-q value] [-a] [--] pid...', 'The default signal for kill is TERM. Use -l to list available signals.');
P('man', '1', 'an interface to the system reference manuals', 'man [section] page', 'man is the system\'s manual pager.');
P('ufw', '8', 'program for managing a netfilter firewall', 'ufw [--dry-run] enable|disable|reload\nufw allow|deny RULE', 'This program is for managing a Linux firewall; it aims to provide an easy to use interface for the user.');
P('sshd_config', '5', 'OpenSSH daemon configuration file', '/etc/ssh/sshd_config', 'sshd reads configuration data from /etc/ssh/sshd_config. Keywords include Port, PermitRootLogin, PasswordAuthentication and PubkeyAuthentication.');
P('sudoers', '5', 'default sudo security policy plugin', '/etc/sudoers', 'The sudoers policy plugin determines a user\'s sudo privileges. Edit it with visudo. A line such as "%sudo ALL=(ALL:ALL) ALL" lets members of group sudo run anything.');
P('free', '1', 'Display amount of free and used memory in the system', 'free [options]', 'free displays the total amount of free and used physical and swap memory in the system.', [['-h, --human', 'show all output fields automatically scaled to shortest three digit unit']]);
P('uname', '1', 'print system information', 'uname [OPTION]...', 'Print certain system information. With no OPTION, same as -s.', [['-a, --all', 'print all information'], ['-r, --kernel-release', 'print the kernel release']]);
addManPage('cd', { section: '1', title: 'bash-builtins', summary: 'change the shell working directory', synopsis: 'cd [-L|[-P [-e]] [-@]] [dir]', description: 'Change the current directory to dir. The default dir is the value of the HOME shell variable.' });

register('man', async (ctx) => {
  const args = ctx.argv.slice(1).filter((a) => !a.startsWith('-'));
  if (ctx.argv.slice(1).some((a) => a === '-k' || a === '-f' || a === '-K')) {
    ctx.note('man search options are not simulated in this lab');
    return 1;
  }
  if (!args.length) { ctx.err("What manual page do you want?\nFor example, try 'man man'.\n"); return 1; }
  let section: string | null = null;
  if (/^\d$/.test(args[0]) && args.length > 1) section = args.shift()!;
  let st = 0;
  for (const name of args) {
    const p = pages.get(name);
    if (!p || (section && p.section !== section)) {
      ctx.err(`No manual entry for ${name}${section ? ` in section ${section}` : ''}\n`);
      st = 16;
      continue;
    }
    ctx.out(render(name, p));
  }
  return st;
}, { pkg: 'man-db' });

// ---------- Batch 2 commands (short original summaries in man format) ----------
P(
  'git',
  '1',
  'the stupid content tracker',
  'git [-v | --version] [-h | --help] [-C <path>] [-c <name>=<value>]\n    <command> [<args>]',
  'Git is a fast, scalable, distributed revision control system. The most used commands are init, clone, status, add, commit, log, diff, branch, checkout, switch, pull and push.',
  [['-C <path>', 'run as if git was started in <path>'], ['-c <name>=<value>', 'pass a configuration parameter for this command only']],
);
P(
  'node',
  '1',
  'server-side JavaScript runtime',
  'node [options] [V8 options] [script.js | -e "script" | -] [--] [arguments]',
  'Node.js is a set of libraries for JavaScript which allows it to be used outside of the browser. It is primarily focused on creating simple, easy-to-build network clients and servers.',
  [['-v, --version', 'print the node version'], ['-e, --eval script', 'evaluate the following argument as JavaScript'], ['-p, --print script', 'identical to -e but prints the result']],
);
P(
  'npm',
  '1',
  'javascript package manager',
  'npm <command> [args]',
  'npm is the package manager for the Node JavaScript platform. It puts modules in place so that node can find ' +
    'them, and manages dependency conflicts. Common commands: init, install, uninstall, run, start, test, ls.',
  [['-g, --global', 'operate in global mode: packages go to the global prefix instead of ./node_modules']],
);
P(
  'pm2',
  '1',
  'process manager for Node.js applications',
  'pm2 <command> [options]',
  'PM2 keeps Node.js applications alive forever, reloads them without downtime and helps with common system admin tasks. Commands: start, stop, restart, delete, list, logs, save, startup.',
  [['--name <name>', 'set a name for the process in the process list'], ['-i, --instances <n>', 'launch n instances in cluster mode']],
);
P(
  'docker',
  '1',
  'the base command for the Docker CLI',
  'docker [OPTIONS] COMMAND [ARG...]',
  'The base command for the Docker CLI. Commands: run, ps, images, pull, build, exec, logs, stop, start, rm, rmi, network, volume, compose.',
  [['-H, --host list', 'daemon socket to connect to'], ['-v, --version', 'print version information and quit']],
);
P(
  'docker-compose',
  '1',
  'define and run multi-container applications with Docker',
  'docker compose [OPTIONS] COMMAND',
  'Compose reads compose.yaml (or docker-compose.yml) and creates the networks, volumes and containers it describes. Commands: up, down, ps, logs, build, pull, restart, stop, config.',
  [['-f, --file', 'compose configuration files'], ['-p, --project-name', 'project name']],
);
P(
  'psql',
  '1',
  'PostgreSQL interactive terminal',
  'psql [option...] [dbname [username]]',
  'psql is a terminal-based front-end to PostgreSQL. It enables you to type in queries interactively, issue them to PostgreSQL, and see the query results.',
  [
    ['-c, --command=command', 'run a single command (SQL or internal) and exit'],
    ['-d, --dbname=dbname', 'database to connect to'],
    ['-U, --username=username', 'connect as this user'],
    ['-l, --list', 'list all available databases, then exit'],
  ],
);
P(
  'mysql',
  '1',
  'the MySQL command-line client',
  'mysql [options] db_name',
  'mysql is a simple SQL shell. It supports interactive and noninteractive use. Statements end with ; or \\g.',
  [
    ['-u, --user=user_name', 'MySQL user name to use when connecting'],
    ['-p, --password[=password]', 'password to use when connecting to the server'],
    ['-e, --execute=statement', 'execute the statement and quit'],
  ],
);
P(
  'redis-cli',
  '1',
  'command line interface to Redis',
  'redis-cli [OPTIONS] [cmd [arg [arg ...]]]',
  'redis-cli is the Redis command line interface: it sends commands to a Redis server and prints the replies. Without a command it starts an interactive prompt.',
  [['-h <hostname>', 'server hostname (default 127.0.0.1)'], ['-p <port>', 'server port (default 6379)'], ['-a <password>', 'password to use when connecting to the server']],
);
P(
  'certbot',
  '1',
  'automatically obtain and install HTTPS certificates from Let\'s Encrypt',
  'certbot [SUBCOMMAND] [options] [-d DOMAIN] [-d DOMAIN] ...',
  'Certbot obtains and installs HTTPS/TLS certificates. With --nginx it validates the names through a temporary ' +
    'nginx configuration and then installs the certificate. Subcommands: certonly, renew, certificates, delete, ' +
    'revoke.',
  [
    ['--nginx', 'use the nginx plugin for authentication and installation'],
    ['-d, --domain DOMAIN', 'domain names to apply; may be given more than once'],
    ['-m, --email EMAIL', 'email used for registration and recovery contact'],
    ['--dry-run', 'test run against the staging server, nothing is saved'],
  ],
);
P(
  'fail2ban-client',
  '1',
  'configure and control the server',
  'fail2ban-client [OPTIONS] <COMMAND>',
  'Fail2Ban reads log files for password failures and bans the matching addresses with firewall rules. fail2ban-client talks to the fail2ban server over its socket.',
  [['status', 'list the active jails'], ['status JAIL', 'show the failed and banned counts of one jail'], ['ping', 'test whether the server is alive']],
);
