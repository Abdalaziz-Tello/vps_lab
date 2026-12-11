import { describe, it, expect } from 'vitest';
import { parse } from '../../src/lab/shell/parser';
import { expandWords, ExpandError, type ExpandEnv } from '../../src/lab/shell/expand';

const mk = (vars: Record<string, string> = {}, over: Partial<ExpandEnv> = {}): ExpandEnv => ({
  vars,
  home: (u) => (u === undefined ? '/root' : u === 'deploy' ? '/home/deploy' : null),
  glob: () => [],
  run: async (c) => (c === 'echo hi' ? 'hi\n\n' : c),
  ...over,
});
const ex = async (line: string, env = mk()) => expandWords(parse(line)[0].first.cmds[0].words, env);

describe('expandWords', () => {
  it('quotes and splitting', async () => {
    expect(await ex(`echo "a b" 'c $X' $X`, mk({ X: '1  2' }))).toEqual(['echo', 'a b', 'c $X', '1', '2']);
    expect(await ex('echo "$X"', mk({ X: '1  2' }))).toEqual(['echo', '1  2']);
    expect(await ex('echo $NOPE x', mk())).toEqual(['echo', 'x']);
    expect(await ex('echo "" x', mk())).toEqual(['echo', '', 'x']);
    expect(await ex('echo a$X"b c"', mk({ X: '1 2' }))).toEqual(['echo', 'a1', '2b c']);
  });
  it('special variables', async () => {
    const env = mk({ '?': '3', HOME: '/root', USER: 'root', PWD: '/tmp' });
    expect(await ex('echo $? ${HOME} $USER $PWD $0 $1 x$$', env)).toEqual(['echo', '3', '/root', 'root', '/tmp', '-bash', 'x1000']);
    expect(await ex('echo $$', { ...env, pid: 4242 })).toEqual(['echo', '4242']);
    expect(await ex('echo "pre-$USER-post ${USER}x"', env)).toEqual(['echo', 'pre-root-post rootx']);
    expect(await ex('echo ${NOPE:-dflt} ${USER:-no}', env)).toEqual(['echo', 'dflt', 'root']);
  });
  it('globs stay literal on no match, expand otherwise', async () => {
    expect(await ex('ls *.conf')).toEqual(['ls', '*.conf']);
    const seen: string[] = [];
    const env = mk({}, { glob: (p) => { seen.push(p); return ['/etc/a.conf', '/etc/b.conf']; } });
    expect(await ex('ls /etc/*.conf', env)).toEqual(['ls', '/etc/a.conf', '/etc/b.conf']);
    expect(seen).toEqual(['/etc/*.conf']);
    expect(await ex('ls "*.conf"', env)).toEqual(['ls', '*.conf']);
  });
  it('tilde', async () => {
    expect(await ex('echo ~deploy/x')).toEqual(['echo', '/home/deploy/x']);
    expect(await ex('echo ~ ~/y ~nobody/z')).toEqual(['echo', '/root', '/root/y', '~nobody/z']);
    expect(await ex('echo a~')).toEqual(['echo', 'a~']);
  });
  it('pattern removal', async () => {
    const env = mk({ F: 'a/b/file.tar.gz' });
    expect(await ex('echo ${F%.*} ${F%%.*} ${F#*/} ${F##*/} ${F%x}', env)).toEqual(['echo', 'a/b/file.tar', 'a/b/file', 'b/file.tar.gz', 'file.tar.gz', 'a/b/file.tar.gz']);
  });
  it('${V:=x} assigns and ${V:?msg} errors', async () => {
    const env = mk({});
    expect(await ex('echo ${V:=hi} ${V}', env)).toEqual(['echo', 'hi', 'hi']);
    expect(env.vars.V).toBe('hi');
    await expect(ex('echo ${U:?gone}', mk())).rejects.toMatchObject({ detail: 'U: gone' });
    await expect(ex('echo ${U:?gone}', mk())).rejects.toBeInstanceOf(ExpandError);
    expect(await ex('echo ${V:?gone}', env)).toEqual(['echo', 'hi']);
  });
  it('ANSI-C quoting', async () => {
    expect(await ex("echo $'a\\tb'")).toEqual(['echo', 'a\tb']);
  });
  it('brace expansion', async () => {
    expect(await ex('mkdir -p /srv/{a,b}')).toEqual(['mkdir', '-p', '/srv/a', '/srv/b']);
    expect(await ex('echo {1..3} {a..c} x{,y}z')).toEqual(['echo', '1', '2', '3', 'a', 'b', 'c', 'xz', 'xyz']);
    expect(await ex('echo {a,b{1,2}}.txt')).toEqual(['echo', 'a.txt', 'b1.txt', 'b2.txt']);
    expect(await ex('echo {3..1} $X{a,b}', mk({ X: 'v' }))).toEqual(['echo', '3', '2', '1', 'va', 'vb']);
    expect(await ex('echo "{a,b}" {x} {}')).toEqual(['echo', '{a,b}', '{x}', '{}']);
  });
  it('command substitution', async () => {
    expect(await ex('echo $(echo hi)')).toEqual(['echo', 'hi']);
    expect(await ex('echo "$(echo hi)"')).toEqual(['echo', 'hi']);
    expect(await ex('echo `echo hi`')).toEqual(['echo', 'hi']);
  });
});
