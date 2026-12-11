import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const MAIN = "from fastapi import FastAPI\n\napp = FastAPI()\n\n@app.get('/')\ndef root():\n    return {'ok': True}\n";

/** A server with python3-venv present (the package itself is added to the catalog separately). */
async function withVenvPkg() {
  const l = await lab();
  l.m.s.packages['python3.12-venv'] = '3.12.3-1ubuntu0.5';
  l.m.s.packages['python3-venv'] = '3.12.3-0ubuntu2';
  l.m.fs.mkdir('/srv/api', ROOT, { parents: true });
  l.m.fs.writeFile('/srv/api/main.py', MAIN, ROOT);
  await l.run('cd /srv/api');
  return l;
}

describe('python3', () => {
  it('is there on a fresh server and answers --version / -V', async () => {
    const { run } = await lab();
    expect(await run('python3 --version')).toEqual({ out: 'Python 3.12.3\n', exit: 0 });
    expect((await run('python3 -V')).out).toBe('Python 3.12.3\n');
    expect((await run('which python3')).out).toBe('/usr/bin/python3\n');
  });
  it('python3 -version gives python\'s own error (-v is fine, -e is not)', async () => {
    const { run } = await lab();
    const r = await run('python3 -version');
    expect(r.exit).toBe(2);
    expect(r.out).toBe("Unknown option: -e\nusage: python3 [option] ... [-c cmd | -m mod | file | -] [arg] ...\nTry `python -h' for more information.\n");
  });
  it('python is not installed by default (python-is-python3)', async () => {
    const { run } = await lab();
    const r = await run('python --version');
    expect(r.exit).toBe(127);
    expect(r.out).toContain('apt install python-is-python3');
  });
  it('python3 on a missing file', async () => {
    const { run } = await lab();
    const r = await run('python3 nosuch.py');
    expect(r.exit).toBe(2);
    expect(r.out).toBe("python3: can't open file '/root/nosuch.py': [Errno 2] No such file or directory\n");
  });
  it('python3 on a program that imports a missing module: ModuleNotFoundError', async () => {
    const { run } = await withVenvPkg();
    const r = await run('python3 main.py');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('ModuleNotFoundError: No module named \'fastapi\'');
    expect(r.out).toContain('File "/srv/api/main.py", line 1, in <module>');
  });
  it('python3 -m with an unknown module', async () => {
    const { run } = await lab();
    const r = await run('python3 -m flask');
    expect(r.exit).toBe(1);
    expect(r.out).toBe('/usr/bin/python3: No module named flask\n');
  });
});

describe('python3 -m venv', () => {
  it('without python3-venv: Ubuntu\'s ensurepip message, a partial folder, exit 1', async () => {
    const { run, m } = await lab();
    const r = await run('python3 -m venv venv');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('The virtual environment was not created successfully because ensurepip is not\navailable.');
    expect(r.out).toContain('    apt install python3.12-venv');
    expect(r.out).toContain('Failing command: /root/venv/bin/python3');
    expect(m.fs.exists('/root/venv/pyvenv.cfg')).toBe(true);
    expect(m.fs.exists('/root/venv/bin/activate')).toBe(false);
  });
  it('creates a plausible venv folder', async () => {
    const { run, m } = await withVenvPkg();
    const r = await run('python3 -m venv venv');
    expect(r).toEqual({ out: '', exit: 0 });
    for (const f of ['pyvenv.cfg', 'bin/activate', 'bin/python', 'bin/python3', 'bin/pip', 'bin/pip3', 'lib/python3.12/site-packages/pip/__init__.py']) {
      expect(m.fs.exists(`/srv/api/venv/${f}`), f).toBe(true);
    }
    expect(m.fs.readFile('/srv/api/venv/pyvenv.cfg', ROOT)).toContain('command = /usr/bin/python3 -m venv /srv/api/venv');
    expect((await run('ls venv')).out).toMatch(/bin\s+include\s+lib\s+lib64\s+pyvenv\.cfg/);
  });
  it('venv without a folder name: usage error', async () => {
    const { run } = await withVenvPkg();
    const r = await run('python3 -m venv');
    expect(r.exit).toBe(2);
    expect(r.out).toContain('venv: error: the following arguments are required: ENV_DIR');
  });
  it('source venv/bin/activate puts the venv first in PATH, shows (venv) and deactivate undoes it', async () => {
    const { run, sh } = await withVenvPkg();
    await run('python3 -m venv venv');
    expect((await run('source venv/bin/activate')).exit).toBe(0);
    expect(sh.prompt()).toMatch(/^\(venv\) /);
    expect((await run('echo $VIRTUAL_ENV')).out).toBe('/srv/api/venv\n');
    expect((await run('which python')).out).toBe('/srv/api/venv/bin/python\n');
    expect((await run('python --version')).out).toBe('Python 3.12.3\n');
    expect((await run('pip --version')).out).toBe('pip 24.0 from /srv/api/venv/lib/python3.12/site-packages/pip (python 3.12)\n');
    await run('deactivate');
    expect(sh.prompt()).not.toMatch(/^\(venv\)/);
    expect((await run('echo "[$VIRTUAL_ENV]"')).out).toBe('[]\n');
    expect((await run('python --version')).exit).toBe(127);
  });
});

describe('pip', () => {
  it('pip3 --version once python3-pip is installed', async () => {
    const { run, m } = await lab();
    m.installPackage('python3-pip');
    expect((await run('pip3 --version')).out).toBe('pip 24.0 from /usr/lib/python3/dist-packages/pip (python 3.12)\n');
    expect((await run('python3 -m pip --version')).out).toBe('pip 24.0 from /usr/lib/python3/dist-packages/pip (python 3.12)\n');
  });
  it('python3 -m pip without python3-pip', async () => {
    const { run } = await lab();
    const r = await run('python3 -m pip install flask');
    expect(r.exit).toBe(1);
    expect(r.out).toBe('/usr/bin/python3: No module named pip\n');
  });
  it('pip install outside a venv: externally-managed-environment (PEP 668)', async () => {
    const { run, m } = await lab();
    m.installPackage('python3-pip');
    const r = await run('pip install fastapi');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('error: externally-managed-environment');
    expect(r.out).toContain('create a virtual environment using python3 -m venv path/to/venv.');
    expect(r.out).toContain('hint: See PEP 668 for the detailed specification.');
  });
  it('pip install in a venv records the packages and creates their commands', async () => {
    const { run, m } = await withVenvPkg();
    await run('python3 -m venv venv');
    await run('source venv/bin/activate');
    const r = await run('pip install fastapi uvicorn');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Collecting fastapi');
    expect(r.out).toMatch(/Successfully installed .*fastapi-0\.115\.6.*uvicorn-0\.32\.1/);
    expect(m.fs.exists('/srv/api/venv/bin/uvicorn')).toBe(true);
    expect((await run('pip freeze')).out).toContain('fastapi==0.115.6\n');
    const again = await run('pip install uvicorn');
    expect(again.out).toContain('Requirement already satisfied: uvicorn in ./venv/lib/python3.12/site-packages (0.32.1)');
  });
  it('pip install -r requirements.txt, and a missing requirements file', async () => {
    const { run, m } = await withVenvPkg();
    await run('python3 -m venv venv');
    m.fs.writeFile('/srv/api/requirements.txt', '# deps\nflask==3.0.0\nrequests>=2.31\n', ROOT);
    const r = await run('venv/bin/pip install -r requirements.txt');
    expect(r.exit).toBe(0);
    expect(r.out).toMatch(/Successfully installed .*flask-3\.0\.0/);
    const miss = await run('venv/bin/pip install -r nope.txt');
    expect(miss.exit).toBe(1);
    expect(miss.out).toBe("ERROR: Could not open requirements file: [Errno 2] No such file or directory: 'nope.txt'\n");
  });
  it('an unknown pip command', async () => {
    const { run, m } = await lab();
    m.installPackage('python3-pip');
    const r = await run('pip instal flask');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('ERROR: unknown command "instal"');
  });
});

describe('uvicorn', () => {
  it('is not there until pip installs it', async () => {
    const { run } = await withVenvPkg();
    const r = await run('uvicorn main:app');
    expect(r.exit).toBe(127);
  });
  it('runs main:app in the foreground on port 8000 until Ctrl+C', async () => {
    const { run, m } = await withVenvPkg();
    await run('python3 -m venv venv && source venv/bin/activate && pip install fastapi uvicorn');
    const r = await run('uvicorn main:app --host 0.0.0.0', [], { ctrlCAfterYields: 3 });
    expect(r.out).toContain('INFO:     Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C to quit)');
    expect(r.out).toContain('INFO:     Shutting down');
    expect(m.s.listeners.some((l) => l.port === 8000)).toBe(false);
  });
  it('a module that is not there, and a missing app attribute', async () => {
    const { run } = await withVenvPkg();
    await run('python3 -m venv venv && source venv/bin/activate && pip install fastapi uvicorn');
    expect((await run('uvicorn app:app')).out).toBe('ERROR:    Error loading ASGI app. Could not import module "app".\n');
    expect((await run('uvicorn main:api')).out).toBe('ERROR:    Error loading ASGI app. Attribute "api" not found in module "main".\n');
    const none = await run('uvicorn');
    expect(none.exit).toBe(2);
    expect(none.out).toContain("Error: Missing argument 'APP'.");
  });
  it('python3 main.py works once fastapi is installed (it starts nothing)', async () => {
    const { run } = await withVenvPkg();
    await run('python3 -m venv venv && source venv/bin/activate && pip install fastapi');
    const r = await run('python main.py');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('[lab]');
  });
});
