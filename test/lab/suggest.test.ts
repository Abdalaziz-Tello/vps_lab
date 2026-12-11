import { describe, it, expect } from 'vitest';
import { editDistance, closestWord } from '../../src/lab/shell/suggest';
import { lab } from '../helpers/lab';

describe('editDistance', () => {
  it('counts edits, a swap of neighbours as one', () => {
    expect(editDistance('usermode', 'usermod')).toBe(1);
    expect(editDistance('systmectl', 'systemctl')).toBe(1);
    expect(editDistance('apgrade', 'upgrade')).toBe(1);
    expect(editDistance('sl', 'ls')).toBe(1);
    expect(editDistance('abc', 'abc')).toBe(0);
    expect(editDistance('kitten', 'sitting')).toBe(3);
  });
  it('closestWord picks the nearest, nothing for far or tiny words', () => {
    expect(closestWord('apgrade', ['update', 'upgrade', 'install'])).toBe('upgrade');
    expect(closestWord('instal', ['update', 'upgrade', 'install'])).toBe('install');
    expect(closestWord('xyzzy', ['update', 'upgrade'])).toBeNull();
    expect(closestWord('sl', ['ls'])).toBeNull();
  });
});

describe('did you mean (command not found)', () => {
  it('suggests a close known command after bash\'s message', async () => {
    const { run } = await lab();
    expect(await run('usermode -aG sudo deploy')).toEqual({ out: 'usermode: command not found\nDid you mean: usermod?\n', exit: 127 });
    expect((await run('systmectl status nginx')).out).toBe('systmectl: command not found\nDid you mean: systemctl?\n');
    expect((await run('sudo systmectl status nginx')).out).toContain('Did you mean: systemctl?');
  });
  it('ls_la means ls -la', async () => {
    const { run } = await lab();
    expect((await run('ls_la')).out).toBe('ls_la: command not found\nDid you mean: ls -la?\n');
  });
  it('no hint for unrelated or very short names, or in scripts', async () => {
    const { run } = await lab();
    expect((await run('foo')).out).toBe('foo: command not found\n');
    expect((await run('qwertyuiop')).out).toBe('qwertyuiop: command not found\n');
    expect((await run('zq')).out).toBe('zq: command not found\n');
    expect((await run("bash -c 'systmectl'")).out).toBe('bash: line 1: systmectl: command not found\n');
  });
  it('apt subcommand typos', async () => {
    const { run } = await lab();
    const r = await run('apt apgrade');
    expect(r.exit).toBe(100);
    expect(r.out).toBe('E: Invalid operation apgrade\nDid you mean: upgrade?\n');
    expect((await run('apt-get instal nginx')).out).toBe('E: Invalid operation instal\nDid you mean: install?\n');
    expect((await run('apt frobnicate')).out).toBe('E: Invalid operation frobnicate\n');
  });
});
