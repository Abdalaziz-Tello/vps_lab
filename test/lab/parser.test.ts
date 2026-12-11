import { describe, it, expect } from 'vitest';
import { parse, ParseError, Incomplete, formatShellError } from '../../src/lab/shell/parser';

const err = (s: string) => { try { parse(s); } catch (e) { return e; } return null; };

describe('parse', () => {
  it('parses and/or lists separated by ;', () => {
    const s = parse('ls -la /etc | grep ssh && echo ok || echo no; cd ~');
    expect(s).toHaveLength(2);
    expect(s[0].first.cmds).toHaveLength(2);
    expect(s[0].rest.map((r) => r.op)).toEqual(['&&', '||']);
    expect(s[0].first.bang).toBe(false);
    expect(s[0].background).toBe(false);
    expect(s[1].first.cmds[0].words[1]).toEqual([{ t: 'tilde', v: '' }]);
  });
  it('splits quoting into parts', () => {
    const c = parse(`echo "a b" 'c $X' $X`)[0].first.cmds[0];
    expect(c.words[1]).toEqual([{ t: 'dq', v: 'a b' }]);
    expect(c.words[2]).toEqual([{ t: 'sq', v: 'c $X' }]);
    expect(c.words[3]).toEqual([{ t: 'var', v: 'X' }]);
  });
  it('parses redirections and fd prefixes', () => {
    const c = parse('echo > out.txt 2>&1')[0].first.cmds[0];
    expect(c.words).toHaveLength(1);
    expect(c.redirs).toEqual([
      { fd: 1, op: '>', target: [{ t: 'lit', v: 'out.txt' }] },
      { fd: 2, op: '>&', target: [{ t: 'lit', v: '1' }] },
    ]);
    expect(parse('ls 2>/dev/null')[0].first.cmds[0].redirs[0].fd).toBe(2);
    expect(parse('ls &> f')[0].first.cmds[0].redirs[0].op).toBe('&>');
    expect(parse('cat < f >> g')[0].first.cmds[0].redirs.map((r) => [r.fd, r.op])).toEqual([[0, '<'], [1, '>>']]);
  });
  it('parses assignments, bang, background, comments', () => {
    const c = parse('A=1 B="x y" env')[0].first.cmds[0];
    expect(c.assigns.map((a) => a.name)).toEqual(['A', 'B']);
    expect(c.assigns[1].value).toEqual([{ t: 'dq', v: 'x y' }]);
    expect(c.words).toHaveLength(1);
    expect(parse('! false')[0].first.bang).toBe(true);
    expect(parse('sleep 1 &')[0].background).toBe(true);
    expect(parse('echo hi # comment')[0].first.cmds[0].words).toHaveLength(2);
    expect(parse('echo a#b')[0].first.cmds[0].words[1]).toEqual([{ t: 'lit', v: 'a#b' }]);
    expect(parse('')).toEqual([]);
    expect(parse('  # only comment')).toEqual([]);
  });
  it('parses globs, subs and backticks', () => {
    expect(parse('ls *.conf')[0].first.cmds[0].words[1]).toEqual([{ t: 'glob', v: '*' }, { t: 'lit', v: '.conf' }]);
    expect(parse('echo $(echo hi)')[0].first.cmds[0].words[1]).toEqual([{ t: 'sub', v: 'echo hi' }]);
    expect(parse('echo `date`')[0].first.cmds[0].words[1]).toEqual([{ t: 'sub', v: 'date' }]);
    expect(parse('echo $(echo $(echo a))')[0].first.cmds[0].words[1]).toEqual([{ t: 'sub', v: 'echo $(echo a)' }]);
  });
  it('reports Incomplete', () => {
    for (const s of ['echo "unterminated', "echo 'x", 'echo hi \\', 'ls |', 'a &&', 'a ||', 'echo $(ls', 'echo `ls']) {
      expect(err(s), s).toBeInstanceOf(Incomplete);
    }
  });
  it('reports bash syntax errors', () => {
    expect((err('| ls') as ParseError).detail).toBe("syntax error near unexpected token `|'");
    expect(err('| ls')).toBeInstanceOf(ParseError);
    expect((err('echo hi >') as ParseError).detail).toBe("syntax error near unexpected token `newline'");
    expect((err('echo hi > ;') as ParseError).detail).toBe("syntax error near unexpected token `;'");
    expect((err('; ls') as ParseError).detail).toBe("syntax error near unexpected token `;'");
    expect((err('ls && && ls') as ParseError).detail).toBe("syntax error near unexpected token `&&'");
    expect((err('echo (') as ParseError).detail).toBe("syntax error near unexpected token `('");
    expect(err('cat <<EOF')).toBeInstanceOf(Incomplete);
  });
  it('formatShellError prefixes by shell type', () => {
    const d = (err('| ls') as ParseError).detail;
    expect(formatShellError(d, true)).toBe("-bash: syntax error near unexpected token `|'");
    expect(formatShellError(d, false)).toBe("bash: syntax error near unexpected token `|'");
    expect(formatShellError('[lab] x is not simulated', true)).toBe('[lab] x is not simulated');
  });
  it('&>> appends', () => {
    expect(parse('ls &>> f')[0].first.cmds[0].redirs[0]).toEqual({ fd: 1, op: '&>>', target: [{ t: 'lit', v: 'f' }] });
  });
  it('flags unsupported expansions', () => {
    expect((err('echo $((1+2))') as ParseError).detail).toBe('[lab] $((...)) arithmetic is not simulated');
    expect((err('echo "$((1+2))"') as ParseError).detail).toBe('[lab] $((...)) arithmetic is not simulated');
    expect((err('echo ${V/a/b}') as ParseError).detail).toBe('[lab] ${V/a/b} is not simulated');
    expect((err('echo ${V:1:2}') as ParseError).detail).toBe('[lab] ${V:1:2} is not simulated');
    expect(err('echo ${V%x} ${V##x} ${V:=y} ${V:?m} ${#V}')).toBeNull();
  });
  it('parses $\'...\' as ANSI-C quoting', () => {
    expect(parse("echo $'a\\nb\\t\\x41\\''")[0].first.cmds[0].words[1]).toEqual([{ t: 'sq', v: "a\nb\tA'" }]);
    expect(err("echo $'x")).toBeInstanceOf(Incomplete);
  });
  it('Incomplete is not a ParseError', () => {
    expect(err('"x')).not.toBeInstanceOf(ParseError);
  });
});
