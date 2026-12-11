import { describe, it, expect } from 'vitest';
import { parseFlags, gnuInvalid } from '../../src/lab/core/flags';

const ls = {
  cmd: 'ls',
  known: 'laRh1dtrFA',
  real: 'aAbBcCdDfFgGhHiIklLmnNopqQrRsStTuUvwxXZ1',
  long: ['all', 'almost-all', 'help'],
  longOptional: ['color'],
  longWithValue: ['width'],
  realLong: ['author', 'full-time'],
  withValue: 'wI',
  invalid: gnuInvalid('ls'),
};

describe('parseFlags', () => {
  it('splits combined short flags and keeps args in order', () => {
    const r = parseFlags(['-la', '/tmp', '-R', 'x'], ls);
    expect([...r.flags].sort()).toEqual(['R', 'a', 'l']);
    expect(r.args).toEqual(['/tmp', 'x']);
    expect(r.error).toBeUndefined();
    expect(r.notes).toEqual([]);
  });

  it('notes real but unsimulated flags', () => {
    const r = parseFlags(['-laZ'], ls);
    expect(r.flags.has('l') && r.flags.has('a')).toBe(true);
    expect(r.flags.has('Z')).toBe(false);
    expect(r.notes).toEqual(['option -Z is not simulated in this lab']);
    expect(r.error).toBeUndefined();
  });

  it('gives the real invalid option text', () => {
    const r = parseFlags(['-y'], ls);
    expect(r.error).toBe("ls: invalid option -- 'y'\nTry 'ls --help' for more information.");
  });

  it('-- ends flags and - is an argument', () => {
    const r = parseFlags(['-l', '--', '-a', '-'], ls);
    expect([...r.flags]).toEqual(['l']);
    expect(r.args).toEqual(['-a', '-']);
  });

  it('long flags: simulated, real-unsimulated, unknown, with =value', () => {
    const r = parseFlags(['--all', '--color=never', '--author'], ls);
    expect(r.flags.has('all') && r.flags.has('color')).toBe(true);
    expect(r.values.color).toBe('never');
    expect(r.notes).toEqual(['option --author is not simulated in this lab']);
    expect(parseFlags(['--bogus'], ls).error).toBe("ls: unrecognized option '--bogus'\nTry 'ls --help' for more information.");
  });

  it('short flags with values: attached or next argument', () => {
    const r = parseFlags(['-w80', '-I', '*.o', 'dir'], ls);
    expect(r.values).toEqual({ w: '80', I: '*.o' });
    expect(r.flags.has('w') && r.flags.has('I')).toBe(true);
    expect(r.args).toEqual(['dir']);
    expect(parseFlags(['-w'], ls).error).toBe("ls: option requires an argument -- 'w'\nTry 'ls --help' for more information.");
  });

  it('long options with values, abbreviations and GNU errors', () => {
    const r = parseFlags(['--width', '80', '--hel', 'x', '--color'], ls);
    expect(r.values.width).toBe('80');
    expect(r.flags.has('help') && r.flags.has('color')).toBe(true);
    expect(r.args).toEqual(['x']);
    expect(parseFlags(['--width=7'], ls).values.width).toBe('7');
    expect(parseFlags(['--all=x'], ls).error).toBe("ls: option '--all' doesn't allow an argument\nTry 'ls --help' for more information.");
    expect(parseFlags(['--al'], ls).error).toBe("ls: option '--al' is ambiguous; possibilities: '--all' '--almost-all'\nTry 'ls --help' for more information.");
    expect(parseFlags(['--all'], ls).flags.has('all')).toBe(true);
    expect(parseFlags(['--width'], ls).error).toBe("ls: option '--width' requires an argument\nTry 'ls --help' for more information.");
    expect(parseFlags(['--auth'], ls).notes).toEqual(['option --author is not simulated in this lab']);
  });
});

