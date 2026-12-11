// Python 3.12 as Ubuntu 24.04 ships it: python3 (options, -m venv, -m pip, -m http.server), pip/pip3 (PEP 668 outside a
// venv, records packages inside one), and uvicorn once pip installed it. No Python code is run: a program that would
// start a server holds its port in the foreground until Ctrl+C (node.ts's hold), anything else gets a [lab] note.
import { FsError } from '../types';
import type { Ctx, CommandFn } from '../types';
import type { Vfs } from '../core/vfs';
import { register, BIN_MARKER } from '../shell/registry';
import { seedBins } from '../core/bins';
import { dropStaleHolds, hold } from './node';
import { baseName, dirName } from './util';

const ROOT = { uid: 0, gid: 0, groups: [0] };
export const PY_VERSION = '3.12.3';
export const PIP_VERSION = '24.0';
const SITE = 'lib/python3.12/site-packages';
const SYS_PIP = '/usr/lib/python3/dist-packages/pip';
const usage = (prog: string): string => `usage: ${prog} [option] ... [-c cmd | -m mod | file | -] [arg] ...\nTry \`python -h' for more information.\n`;

const hash = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h; };
const lexists = (fs: Vfs, p: string): boolean => { try { fs.lstat(p); return true; } catch { return false; } };
const read = (fs: Vfs, p: string): string | null => { try { return fs.readFile(p, ROOT); } catch { return null; } };

// ---------- which interpreter ----------

/** The file `ctx.argv[0]` runs: by path when it has a `/`, else the first match in $PATH. */
function exePath(ctx: Ctx): string {
  const name = ctx.argv[0];
  const fs = ctx.m.fs;
  if (name.includes('/')) return fs.resolve(ctx.cwd, name);
  for (const raw of (ctx.env.PATH ?? '').split(':')) {
    const d = fs.resolve(ctx.cwd, raw || '.');
    const p = d === '/' ? `/${name}` : `${d}/${name}`;
    if (lexists(fs, p)) return p;
  }
  return `/usr/bin/${name}`;
}
/** The virtual environment the program at `exe` belongs to (its folder holds pyvenv.cfg), or null. */
function venvOf(fs: Vfs, exe: string): string | null {
  const root = dirName(dirName(exe));
  return fs.exists(`${root}/pyvenv.cfg`) ? root : null;
}
const ensurepip = (ctx: Ctx): boolean => 'python3.12-venv' in ctx.m.s.packages || 'python3-venv' in ctx.m.s.packages;
const sysPip = (ctx: Ctx): boolean => 'python3-pip' in ctx.m.s.packages;

/** Folders imports are found in: the venv's site-packages, else the system ones. */
function sitesOf(ctx: Ctx, venv: string | null): string[] {
  if (venv) return [`${venv}/${SITE}`];
  return ['/usr/lib/python3/dist-packages', '/usr/local/lib/python3.12/dist-packages', `${ctx.home}/.local/${SITE}`];
}

// ---------- pip package data ----------

const KNOWN: Record<string, [string, string[]]> = {
  fastapi: ['0.115.6', ['starlette', 'pydantic', 'typing-extensions']],
  starlette: ['0.41.3', ['anyio']],
  anyio: ['4.7.0', ['idna', 'sniffio']],
  pydantic: ['2.10.3', ['annotated-types', 'pydantic-core', 'typing-extensions']],
  'pydantic-core': ['2.27.1', ['typing-extensions']],
  uvicorn: ['0.32.1', ['click', 'h11']],
  flask: ['3.1.0', ['werkzeug', 'jinja2', 'itsdangerous', 'click', 'blinker']],
  jinja2: ['3.1.4', ['markupsafe']],
  werkzeug: ['3.1.3', ['markupsafe']],
  requests: ['2.32.3', ['charset-normalizer', 'idna', 'urllib3', 'certifi']],
  django: ['5.1.4', ['asgiref', 'sqlparse']],
  gunicorn: ['23.0.0', ['packaging']],
  sqlalchemy: ['2.0.36', ['typing-extensions']],
  'python-dotenv': ['1.0.1', []],
  click: ['8.1.7', []], h11: ['0.14.0', []], idna: ['3.10', []], sniffio: ['1.3.1', []], 'typing-extensions': ['4.12.2', []],
  'annotated-types': ['0.7.0', []], markupsafe: ['3.0.2', []], itsdangerous: ['2.2.0', []], blinker: ['1.9.0', []],
  certifi: ['2024.8.30', []], 'charset-normalizer': ['3.4.0', []], urllib3: ['2.2.3', []], asgiref: ['3.8.1', []],
  sqlparse: ['0.5.3', []], packaging: ['24.2', []],
};
/** Commands a package puts in bin/ (uvicorn is simulated; the others answer with the placeholder note). */
const SCRIPTS: Record<string, string[]> = { uvicorn: ['uvicorn'], gunicorn: ['gunicorn'], flask: ['flask'], django: ['django-admin'], 'python-dotenv': ['dotenv'] };
/** Import name for the pip names where it differs. */
const IMPORT_OF: Record<string, string> = { 'python-dotenv': 'dotenv', 'psycopg2-binary': 'psycopg2', pyyaml: 'yaml', beautifulsoup4: 'bs4', 'typing-extensions': 'typing_extensions' };
/** Third-party imports a program is checked for (anything else is assumed to be the standard library). */
const THIRD_PARTY = new Set(['fastapi', 'flask', 'django', 'uvicorn', 'requests', 'gunicorn', 'pydantic', 'sqlalchemy', 'dotenv', 'starlette', 'jinja2', 'psycopg2', 'pymysql', 'numpy', 'pandas', 'yaml', 'bs4']);

const canon = (n: string): string => n.toLowerCase().replace(/[._]+/g, '-');
const importDir = (n: string): string => IMPORT_OF[canon(n)] ?? canon(n).replace(/-/g, '_');
const versionOf = (n: string): string => KNOWN[canon(n)]?.[0] ?? `${1 + hash(n) % 4}.${hash(n + 'm') % 12}.${hash(n + 'p') % 9}`;

interface Installed { name: string; version: string }
function installedIn(fs: Vfs, site: string): Installed[] {
  let names: string[] = [];
  try { names = fs.readdir(site, ROOT); } catch { return []; }
  return names.filter((n) => n.endsWith('.dist-info')).flatMap((d) => {
    const meta = read(fs, `${site}/${d}/METADATA`) ?? '';
    const name = /^Name: (.+)$/m.exec(meta)?.[1];
    const version = /^Version: (.+)$/m.exec(meta)?.[1];
    return name && version ? [{ name, version }] : [];
  }).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}
const hasModule = (ctx: Ctx, venv: string | null, mod: string): boolean =>
  sitesOf(ctx, venv).some((s) => ctx.m.fs.exists(`${s}/${mod}`)) || (mod === 'pip' && (venv ? ctx.m.fs.exists(`${venv}/${SITE}/pip`) : sysPip(ctx)));

// ---------- writing files ----------

class Denied extends Error { constructor(readonly path: string) { super(path); } }
function mk(ctx: Ctx, p: string): void {
  try { ctx.m.fs.mkdir(p, ctx.cred, { parents: true, mode: 0o777 & ~ctx.umask }); } catch (e) { if (e instanceof FsError) throw new Denied(e.path || p); throw e; }
}
function put(ctx: Ctx, p: string, data: string, mode = 0o666): void {
  mk(ctx, dirName(p));
  try { ctx.m.fs.writeFile(p, data, ctx.cred, { mode: mode & ~ctx.umask }); } catch (e) { if (e instanceof FsError) throw new Denied(e.path || p); throw e; }
}
function link(ctx: Ctx, target: string, p: string): void {
  if (lexists(ctx.m.fs, p)) return;
  try { ctx.m.fs.symlink(target, p, ctx.cred); } catch (e) { if (e instanceof FsError) throw new Denied(e.path || p); throw e; }
}
const bin = (ctx: Ctx, dir: string, name: string): void => put(ctx, `${dir}/${name}`, `${BIN_MARKER}${name}\n`, 0o777);

// ---------- venv ----------

const VENV_USAGE = 'usage: venv [-h] [--system-site-packages] [--symlinks | --copies] [--clear]\n            [--upgrade] [--without-pip] [--prompt PROMPT] [--upgrade-deps]\n            ENV_DIR [ENV_DIR ...]\n';

function activateScript(dir: string, prompt: string): string {
  return `# This file must be used with "source bin/activate" *from bash*
# You cannot run it directly

# lab: deactivate is an alias here (the real file defines it as a shell function)
alias deactivate='PATH="$_OLD_VIRTUAL_PATH"; export PATH; unset VIRTUAL_ENV VIRTUAL_ENV_PROMPT _OLD_VIRTUAL_PATH; unalias deactivate'

VIRTUAL_ENV="${dir}"
export VIRTUAL_ENV

_OLD_VIRTUAL_PATH="$PATH"
PATH="$VIRTUAL_ENV/bin:$PATH"
export PATH

VIRTUAL_ENV_PROMPT="(${prompt}) "
export VIRTUAL_ENV_PROMPT
`;
}

function makeVenv(ctx: Ctx, args: string[]): number {
  let withoutPip = false, sysSite = false, prompt: string | null = null;
  const dirs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') { ctx.out(`${VENV_USAGE}\nCreates virtual Python environments in one or more target directories.\n`); return 0; }
    if (a === '--without-pip') withoutPip = true;
    else if (a === '--system-site-packages') sysSite = true;
    else if (a === '--prompt') prompt = args[++i] ?? '';
    else if (a.startsWith('--prompt=')) prompt = a.slice(9);
    else if (['--clear', '--upgrade', '--upgrade-deps', '--symlinks', '--copies'].includes(a)) { /* no visible effect here */ }
    else if (a.startsWith('-')) { ctx.err(`${VENV_USAGE}venv: error: unrecognized arguments: ${a}\n`); return 2; }
    else dirs.push(a);
  }
  if (!dirs.length) { ctx.err(`${VENV_USAGE}venv: error: the following arguments are required: ENV_DIR\n`); return 2; }
  if (!ctx.m.fs.exists('/usr/bin/python3')) seedBins(ctx.m, [{ name: 'python3', path: '/usr/bin/python3' }]);
  for (const d of dirs) {
    const dir = ctx.m.fs.resolve(ctx.cwd, d);
    try {
      mk(ctx, `${dir}/bin`); mk(ctx, `${dir}/include/python3.12`); mk(ctx, `${dir}/${SITE}`);
      link(ctx, 'lib', `${dir}/lib64`);
      put(ctx, `${dir}/pyvenv.cfg`, `home = /usr/bin\ninclude-system-site-packages = ${sysSite}\nversion = ${PY_VERSION}\nexecutable = /usr/bin/python3.12\ncommand = /usr/bin/python3 -m venv ${dir}\n`);
      link(ctx, '/usr/bin/python3', `${dir}/bin/python`);
      link(ctx, 'python', `${dir}/bin/python3`);
      link(ctx, 'python', `${dir}/bin/python3.12`);
      if (!withoutPip) {
        if (!ensurepip(ctx)) {
          ctx.out(`The virtual environment was not created successfully because ensurepip is not\navailable.  On Debian/Ubuntu systems, you need to install the python3-venv\npackage using the following command.\n\n    apt install python3.12-venv\n\nYou may need to use sudo with that command.  After installing the python3-venv\npackage, recreate your virtual environment.\n\nFailing command: ${dir}/bin/python3\n`);
          return 1;
        }
        put(ctx, `${dir}/${SITE}/pip/__init__.py`, `__version__ = "${PIP_VERSION}"\n`);
        put(ctx, `${dir}/${SITE}/pip-${PIP_VERSION}.dist-info/METADATA`, `Metadata-Version: 2.1\nName: pip\nVersion: ${PIP_VERSION}\n`);
        for (const n of ['pip', 'pip3', 'pip3.12']) bin(ctx, `${dir}/bin`, n);
      }
      const p = prompt ?? baseName(dir);
      put(ctx, `${dir}/bin/activate`, activateScript(dir, p));
      put(ctx, `${dir}/bin/activate.csh`, `# This file must be used with "source bin/activate.csh" *from csh*.\nsetenv VIRTUAL_ENV "${dir}"\n`);
      put(ctx, `${dir}/bin/activate.fish`, `# This file must be used with "source <venv>/bin/activate.fish" *from fish*\nset -gx VIRTUAL_ENV "${dir}"\n`);
      put(ctx, `${dir}/bin/Activate.ps1`, `<#\n.Synopsis\nActivate a Python virtual environment for the current PowerShell session.\n#>\n`);
    } catch (e) {
      if (e instanceof Denied) { ctx.err(`Error: [Errno 13] Permission denied: '${e.path}'\n`); return 1; }
      throw e;
    }
  }
  return 0;
}

// ---------- pip ----------

const PEP668 = `error: externally-managed-environment

× This environment is externally managed
╰─> To install Python packages system-wide, try apt install
    python3-xyz, where xyz is the package you are trying to
    install.

    If you wish to install a non-Debian-packaged Python package,
    create a virtual environment using python3 -m venv path/to/venv.
    Then use path/to/venv/bin/python and path/to/venv/bin/pip. Make
    sure you have python3-full installed.

    If you wish to install a non-Debian packaged Python application,
    it may be easiest to use pipx install xyz, which will manage a
    virtual environment for you. Make sure you have pipx installed.

    See /usr/share/doc/python3.12/README.venv for more information.

note: If you believe this is a mistake, please contact your Python installation or OS distribution provider. You can override this, at the risk of breaking your Python installation or OS, by passing --break-system-packages.
hint: See PEP 668 for the detailed specification.
`;
const PIP_CMDS = ['install', 'download', 'uninstall', 'freeze', 'inspect', 'list', 'show', 'check', 'config', 'search', 'cache', 'index', 'wheel', 'hash', 'completion', 'debug', 'help'];

/** Where pip installs: the venv, or (with --break-system-packages) /usr/local for root and ~/.local for a user. */
interface Target { site: string; bin: string; user?: boolean }

function shown(ctx: Ctx, p: string): string {
  return p.startsWith(ctx.cwd + '/') ? `./${p.slice(ctx.cwd.length + 1)}` : p;
}

function pipInstall(ctx: Ctx, venv: string | null, args: string[]): number {
  const fs = ctx.m.fs;
  const breakSys = args.includes('--break-system-packages');
  const specs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-r' || a === '--requirement' || a.startsWith('-r') && a.length > 2) {
      const f = a.length > 2 && a.startsWith('-r') ? a.slice(2) : args[++i] ?? '';
      const text = read(fs, fs.resolve(ctx.cwd, f));
      if (text === null) { ctx.err(`ERROR: Could not open requirements file: [Errno 2] No such file or directory: '${f}'\n`); return 1; }
      for (const l of text.split('\n')) { const t = l.replace(/#.*/, '').trim(); if (t && !t.startsWith('-')) specs.push(t); }
    } else if (!a.startsWith('-')) specs.push(a);
  }
  if (!venv && !breakSys) { ctx.err(PEP668); return 1; }
  if (!specs.length) { ctx.err('ERROR: You must give at least one requirement to install (see "pip help install")\n'); return 1; }
  let target: Target;
  if (venv) target = { site: `${venv}/${SITE}`, bin: `${venv}/bin` };
  else if (ctx.cred.uid === 0) target = { site: '/usr/local/lib/python3.12/dist-packages', bin: '/usr/local/bin' };
  else target = { site: `${ctx.home}/.local/${SITE}`, bin: `${ctx.home}/.local/bin`, user: true };
  if (target.user) ctx.out('Defaulting to user installation because normal site-packages is not writeable\n');
  const have = new Map(installedIn(fs, target.site).map((p) => [canon(p.name), p.version]));
  const order: { name: string; version: string }[] = [];
  const seen = new Set<string>();
  const out: string[] = [];
  const visit = (spec: string, parent: string | null): void => {
    const name = /^[A-Za-z0-9][A-Za-z0-9._-]*/.exec(spec)?.[0];
    if (!name) return;
    const key = canon(name);
    if (seen.has(key)) return;
    seen.add(key);
    const pinned = /==\s*([\w.]+)/.exec(spec)?.[1];
    const from = parent ? ` (from ${parent})` : '';
    const at = have.get(key);
    if (at && (!pinned || pinned === at)) {
      out.push(`Requirement already satisfied: ${spec} in ${shown(ctx, target.site)}${from} (${at})`);
    } else {
      const version = pinned ?? versionOf(name);
      out.push(`Collecting ${spec}${from}`, `  Downloading ${name.replace(/-/g, '_')}-${version}-py3-none-any.whl.metadata (${2 + hash(name) % 40} kB)`);
      for (const d of KNOWN[key]?.[1] ?? []) visit(d, name);
      order.push({ name: KNOWN[key] ? key : name, version });
      return;
    }
    for (const d of KNOWN[key]?.[1] ?? []) visit(d, name);
  };
  for (const s of specs) visit(s, null);
  ctx.out(out.join('\n') + '\n');
  if (!order.length) return 0;
  try {
    for (const p of order) {
      const dist = `${target.site}/${p.name.replace(/-/g, '_')}-${p.version}.dist-info`;
      put(ctx, `${target.site}/${importDir(p.name)}/__init__.py`, '');
      put(ctx, `${dist}/METADATA`, `Metadata-Version: 2.1\nName: ${p.name}\nVersion: ${p.version}\n`);
      for (const s of SCRIPTS[canon(p.name)] ?? []) bin(ctx, target.bin, s);
    }
  } catch (e) {
    if (e instanceof Denied) { ctx.err(`ERROR: Could not install packages due to an OSError: [Errno 13] Permission denied: '${e.path}'\nCheck the permissions.\n\n`); return 1; }
    throw e;
  }
  const sorted = [...order].sort((a, b) => a.name.localeCompare(b.name));
  ctx.out(`Installing collected packages: ${order.map((p) => p.name).join(', ')}\nSuccessfully installed ${sorted.map((p) => `${p.name}-${p.version}`).join(' ')}\n`);
  ctx.note('packages are not downloaded in this lab: pip records them only');
  return 0;
}

async function pip(ctx: Ctx, venv: string | null, args: string[]): Promise<number> {
  const sub = args.find((a) => !a.startsWith('-'));
  if (args[0] === '--version' || args[0] === '-V') {
    ctx.out(`pip ${PIP_VERSION} from ${venv ? `${venv}/${SITE}/pip` : SYS_PIP} (python 3.12)\n`);
    return 0;
  }
  const rest = sub ? args.slice(args.indexOf(sub) + 1) : [];
  const site = venv ? `${venv}/${SITE}` : null;
  switch (sub) {
    case undefined: case 'help':
      ctx.out(`\nUsage:   \n  pip <command> [options]\n\nCommands:\n  install                     Install packages.\n  uninstall                   Uninstall packages.\n  freeze                      Output installed packages in requirements format.\n  list                        List installed packages.\n  show                        Show information about installed packages.\n  help                        Show help for commands.\n`);
      return 0;
    case 'install': return pipInstall(ctx, venv, rest);
    case 'freeze': {
      const pkgs = (site ? installedIn(ctx.m.fs, site) : sitesOf(ctx, null).flatMap((s) => installedIn(ctx.m.fs, s))).filter((p) => p.name !== 'pip');
      ctx.out(pkgs.map((p) => `${p.name}==${p.version}\n`).join(''));
      return 0;
    }
    case 'list': {
      const pkgs = site ? installedIn(ctx.m.fs, site) : [{ name: 'pip', version: PIP_VERSION }, ...sitesOf(ctx, null).flatMap((s) => installedIn(ctx.m.fs, s))];
      const w = Math.max(7, ...pkgs.map((p) => p.name.length));
      const v = Math.max(7, ...pkgs.map((p) => p.version.length));
      ctx.out(`${'Package'.padEnd(w)} Version\n${'-'.repeat(w)} ${'-'.repeat(v)}\n${pkgs.map((p) => `${p.name.padEnd(w)} ${p.version}\n`).join('')}`);
      return 0;
    }
    default: {
      if (PIP_CMDS.includes(sub)) { ctx.note(`pip ${sub} is not simulated in this lab`); return 0; }
      const close = PIP_CMDS.find((c) => c.startsWith(sub.slice(0, 3)) || sub.startsWith(c.slice(0, 4)));
      ctx.err(`ERROR: unknown command "${sub}"${close ? ` - maybe you meant "${close}"` : ''}\n`);
      return 1;
    }
  }
}

const pipCmd: CommandFn = (ctx) => pip(ctx, venvOf(ctx.m.fs, exePath(ctx)), ctx.argv.slice(1));
register('pip', pipCmd, { pkg: 'python3-pip', path: '/usr/bin/pip' });
register('pip3', pipCmd, { pkg: 'python3-pip', path: '/usr/bin/pip3' });
// Only inside a venv (its bin/pip3.12); `pip:` commands are never on a fresh $PATH.
register('pip3.12', pipCmd, { pkg: 'pip:pip3.12', path: '/usr/local/bin/pip3.12' });

// ---------- servers ----------

const pidOf = (dir: string): number => 2000 + hash(dir) % 30000;

/** uvicorn's startup lines, the port held until Ctrl+C, then its shutdown lines. */
async function serveAsgi(ctx: Ctx, dir: string, host: string, port: number, reload: boolean): Promise<number> {
  dropStaleHolds(ctx.m);
  if (ctx.m.s.listeners.some((l) => l.port === port)) { ctx.err('ERROR:    [Errno 98] Address already in use\n'); return 1; }
  if (port < 1024 && ctx.cred.uid !== 0) { ctx.err(`ERROR:    [Errno 13] error while attempting to bind on address ('${host}', ${port}): permission denied\n`); return 1; }
  const pid = pidOf(dir);
  const run = `INFO:     Uvicorn running on http://${host}:${port} (Press CTRL+C to quit)\n`;
  ctx.err(reload
    ? `INFO:     Will watch for changes in these directories: ['${dir}']\n${run}INFO:     Started reloader process [${pid - 1}] using StatReload\n`
    : '');
  ctx.err(`INFO:     Started server process [${pid}]\nINFO:     Waiting for application startup.\nINFO:     Application startup complete.\n${reload ? '' : run}`);
  ctx.note('the app would now run in the foreground; press Ctrl+C to stop');
  await hold(ctx, port, { name: baseName(dir) || 'app', cwd: dir });
  ctx.err(`INFO:     Shutting down\nINFO:     Waiting for application shutdown.\nINFO:     Application shutdown complete.\nINFO:     Finished server process [${pid}]\n${reload ? `INFO:     Stopping reloader process [${pid - 1}]\n` : ''}`);
  return 0;
}

const UVICORN_USAGE = "Usage: uvicorn [OPTIONS] APP\nTry 'uvicorn --help' for help.\n\n";
async function uvicorn(ctx: Ctx, args: string[]): Promise<number> {
  let host = '127.0.0.1', port = 8000, reload = false, appDir = '.';
  let spec: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const [k, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, null];
    const val = () => inline ?? args[++i] ?? '';
    if (k === '--version') { ctx.out(`Running uvicorn ${KNOWN.uvicorn[0]} with CPython ${PY_VERSION} on Linux\n`); return 0; }
    if (k === '--help') { ctx.out(`${UVICORN_USAGE.split('\n')[0]}\n\nOptions:\n  --host TEXT     Bind socket to this host.  [default: 127.0.0.1]\n  --port INTEGER  Bind socket to this port.  [default: 8000]\n  --reload        Enable auto-reload.\n  --app-dir TEXT  Look for APP in the specified directory.\n`); return 0; }
    if (k === '--host') host = val();
    else if (k === '--port') {
      const v = val();
      if (!/^\d+$/.test(v)) { ctx.err(`${UVICORN_USAGE}Error: Invalid value for '--port': '${v}' is not a valid integer.\n`); return 2; }
      port = +v;
    } else if (k === '--reload') reload = true;
    else if (k === '--app-dir') appDir = val();
    else if (k === '--workers' || k === '--log-level' || k === '--root-path' || k === '--env-file') val();
    else if (k.startsWith('-')) { if (!/^--(?:proxy-headers|no-access-log|forwarded-allow-ips)/.test(k)) { ctx.err(`${UVICORN_USAGE}Error: No such option: ${k}\n`); return 2; } }
    else if (spec === null) spec = a;
  }
  if (spec === null) { ctx.err(`${UVICORN_USAGE}Error: Missing argument 'APP'.\n`); return 2; }
  const [mod, attr] = spec.split(':');
  if (!attr) { ctx.err(`ERROR:    Error loading ASGI app. Import string "${spec}" must be in format "<module>:<attribute>".\n`); return 1; }
  const dir = ctx.m.fs.resolve(ctx.cwd, appDir);
  const rel = mod.replace(/\./g, '/');
  const src = read(ctx.m.fs, `${dir}/${rel}.py`) ?? read(ctx.m.fs, `${dir}/${rel}/__init__.py`);
  if (src === null) { ctx.err(`ERROR:    Error loading ASGI app. Could not import module "${mod}".\n`); return 1; }
  if (!new RegExp(`^(?:${attr}\\s*[:=]|def ${attr}\\b|async def ${attr}\\b|from .* import .*\\b${attr}\\b)`, 'm').test(src)) {
    ctx.err(`ERROR:    Error loading ASGI app. Attribute "${attr}" not found in module "${mod}".\n`);
    return 1;
  }
  return serveAsgi(ctx, dir, host, port, reload);
}
register('uvicorn', (ctx) => uvicorn(ctx, ctx.argv.slice(1)), { pkg: 'pip:uvicorn', path: '/usr/local/bin/uvicorn' });

async function httpServer(ctx: Ctx, args: string[]): Promise<number> {
  const port = /^\d+$/.test(args.find((a) => !a.startsWith('-')) ?? '') ? +args.find((a) => !a.startsWith('-'))! : 8000;
  dropStaleHolds(ctx.m);
  if (ctx.m.s.listeners.some((l) => l.port === port)) { ctx.err('OSError: [Errno 98] Address already in use\n'); return 1; }
  ctx.out(`Serving HTTP on 0.0.0.0 port ${port} (http://0.0.0.0:${port}/) ...\n`);
  ctx.note('the app would now run in the foreground; press Ctrl+C to stop');
  await hold(ctx, port, { name: baseName(ctx.cwd) || 'app', cwd: ctx.cwd });
  ctx.out('\nKeyboard interrupt received, exiting.\n');
  return 0;
}

// ---------- python3 ----------

const STDLIB_MAINS = new Set(['json.tool', 'ensurepip', 'unittest', 'pydoc', 'timeit', 'zipfile', 'py_compile', 'compileall', 'site', 'this', 'platform', 'calendar', 'sqlite3', 'base64', 'tarfile', 'webbrowser', 'pdb', 'cProfile', 'doctest', 'asyncio']);
const FLAGS = new Set('bBdEiIOPqsSuvx'.split(''));

async function runModule(ctx: Ctx, exe: string, venv: string | null, mod: string, args: string[]): Promise<number> {
  if (mod === 'venv') return makeVenv(ctx, args);
  if (mod === 'http.server') return httpServer(ctx, args);
  const top = mod.split('.')[0];
  if (STDLIB_MAINS.has(mod)) { ctx.note(`python3 -m ${mod} is not simulated in this lab`); return 0; }
  if (!hasModule(ctx, venv, importDir(top))) { ctx.err(`${exe}: No module named ${mod}\n`); return 1; }
  if (mod === 'pip') return pip(ctx, venv, args);
  if (mod === 'uvicorn') return uvicorn(ctx, args);
  ctx.note(`python3 -m ${mod} is not simulated in this lab`);
  return 0;
}

async function runFile(ctx: Ctx, venv: string | null, file: string, shownName: string): Promise<number> {
  const fs = ctx.m.fs;
  const path = fs.resolve(ctx.cwd, file);
  let src: string;
  try {
    if (fs.stat(path, ctx.cred).kind === 'dir') {
      ctx.err(`${ctx.argv[0]}: can't find '__main__' module in '${shownName}'\n`);
      return 1;
    }
    src = fs.readFile(path, ctx.cred);
  } catch (e) {
    if (!(e instanceof FsError)) throw e;
    const why = e.code === 'EACCES' ? '[Errno 13] Permission denied' : '[Errno 2] No such file or directory';
    ctx.err(`${ctx.argv[0]}: can't open file '${path}': ${why}\n`);
    return 2;
  }
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+))/.exec(lines[i]);
    const name = m ? (m[1] ?? m[2]).split('.')[0] : null;
    if (name && THIRD_PARTY.has(name) && !hasModule(ctx, venv, name)) {
      ctx.err(`Traceback (most recent call last):\n  File "${path}", line ${i + 1}, in <module>\n    ${lines[i].trim()}\nModuleNotFoundError: No module named '${name}'\n`);
      return 1;
    }
  }
  const dir = dirName(path);
  const portArg = /\bport\s*=\s*(\d+)/.exec(src);
  const hostArg = /\bhost\s*=\s*["']([^"']+)["']/.exec(src);
  if (/\buvicorn\.run\(/.test(src)) return serveAsgi(ctx, dir, hostArg?.[1] ?? '127.0.0.1', portArg ? +portArg[1] : 8000, false);
  if (/\bflask\b/i.test(src) && /\bapp\.run\(/.test(src)) {
    const port = portArg ? +portArg[1] : 5000;
    dropStaleHolds(ctx.m);
    if (ctx.m.s.listeners.some((l) => l.port === port)) { ctx.err(`Address already in use\nPort ${port} is in use by another program. Either identify and stop that program, or start the server with a different port.\n`); return 1; }
    const host = hostArg?.[1] ?? '127.0.0.1';
    ctx.out(` * Serving Flask app '${baseName(path).replace(/\.py$/, '')}'\n * Debug mode: off\n`);
    ctx.err(`WARNING: This is a development server. Do not use it in a production deployment. Use a production WSGI server instead.\n * Running on http://${host}:${port}\nPress CTRL+C to quit\n`);
    ctx.note('the app would now run in the foreground; press Ctrl+C to stop');
    await hold(ctx, port, { name: baseName(dir) || 'app', cwd: dir });
    return 0;
  }
  ctx.note('running Python programs is only simulated for programs that start a server');
  return 0;
}

const python: CommandFn = async (ctx) => {
  const exe = exePath(ctx);
  const USAGE = usage(ctx.argv[0]);
  const venv = venvOf(ctx.m.fs, exe);
  const args = ctx.argv.slice(1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--version') { ctx.out(`Python ${PY_VERSION}\n`); return 0; }
    if (a === '--help') { ctx.out(`${USAGE.split('\n')[0]}\nOptions (and corresponding environment variables):\n-c cmd : program passed in as string (terminates option list)\n-m mod : run library module as a script (terminates option list)\n-V     : print the Python version number and exit (also --version)\n`); return 0; }
    if (a === '-' ) { ctx.note('reading a program from stdin is not simulated in this lab'); return 0; }
    if (!a.startsWith('-')) return runFile(ctx, venv, a, a);
    if (a.startsWith('--')) { ctx.err(`unknown option ${a}\n${USAGE}`); return 2; }
    for (let j = 1; j < a.length; j++) {
      const ch = a[j];
      if (ch === 'V') { ctx.out(`Python ${PY_VERSION}\n`); return 0; }
      if (ch === 'h' || ch === '?') { ctx.out(`${USAGE.split('\n')[0]}\n`); return 0; }
      if (ch === 'c' || ch === 'm' || ch === 'W' || ch === 'X') {
        const val = a.length > j + 1 ? a.slice(j + 1) : args[++i];
        if (val === undefined) { ctx.err(`Argument expected for the -${ch} option\n${USAGE}`); return 2; }
        if (ch === 'm') return runModule(ctx, exe, venv, val, args.slice(i + 1));
        if (ch === 'c') {
          const pr = /^\s*print\(\s*(['"])(.*?)\1\s*\)\s*$/.exec(val);
          if (pr) { ctx.out(`${pr[2]}\n`); return 0; }
          ctx.note('running Python code is not simulated in this lab');
          return 0;
        }
        break;
      }
      if (!FLAGS.has(ch)) { ctx.err(`Unknown option: -${ch}\n${USAGE}`); return 2; }
    }
  }
  ctx.note(`the ${baseName(ctx.argv[0])} interactive prompt is not simulated in this lab`);
  return 0;
};
register('python3', python, { pkg: 'python3', path: '/usr/bin/python3' });
register('python3.12', python, { pkg: 'python3', path: '/usr/bin/python3.12' });
register('python', python, { pkg: 'python-is-python3', path: '/usr/bin/python' });
