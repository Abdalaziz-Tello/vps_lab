import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';

// The worked example from docs/adding-a-command.md: GNU hello, shipped by the package `hello`.
describe('hello (worked example for docs/adding-a-command.md)', () => {
  it('is not installed: root sees the plain apt hint', async () => {
    const { run } = await lab();
    const r = await run('hello');
    expect(r.exit).toBe(127);
    expect(r.out).toBe("Command 'hello' not found, but can be installed with:\n\napt install hello\n\n");
  });

  it('is not installed: a normal user sees the sudo hint', async () => {
    const { run } = await lab({ user: 'deploy' });
    const r = await run('hello');
    expect(r.exit).toBe(127);
    expect(r.out).toBe("Command 'hello' not found, but can be installed with:\n\nsudo apt install hello\n\n");
  });

  it('works after sudo apt install hello', async () => {
    const { run, m } = await lab();
    expect((await run('apt install -y hello')).exit).toBe(0);
    expect(m.s.packages.hello).toBeDefined();
    expect(await run('hello')).toEqual({ out: 'Hello, world!\n', exit: 0 });
    expect((await run('hello -g "Hi"')).out).toBe('Hi\n');
    expect((await run('hello --version')).out.split('\n')[0]).toBe('hello (GNU Hello) 2.10');
    const h = (await run('hello --help')).out;
    expect(h).toContain('Usage: hello [OPTION]...');
    expect(h).toContain('Print a friendly, customizable greeting.');
    expect((await run('hello -h')).out).toBe(h);
    expect((await run('hello --bogus')).exit).toBe(1);
    expect((await run('man hello')).out).toContain('--help');
    expect((await run('which hello')).out).toBe('/usr/bin/hello\n');
    expect((await run('man hello')).out).toContain('NAME\n       hello - ');
  });
});
