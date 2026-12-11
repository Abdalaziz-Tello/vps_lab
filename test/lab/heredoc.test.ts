import { describe, it, expect } from 'vitest';
import { parse, Incomplete, ParseError } from '../../src/lab/shell/parser';
import { readCommand } from '../../src/lab/tty/read-command';
import { LineEditor, flattenHistory } from '../../src/lab/tty/line-editor';
import { lab } from '../helpers/lab';

const err = (s: string) => { try { parse(s); } catch (e) { return e; } return null; };
const ROOT = { uid: 0, gid: 0, groups: [0] };

describe('here-documents: parser', () => {
  it('collects the body up to the delimiter', () => {
    const c = parse("cat << 'EOF' > f\nline $X\n  two\nEOF")[0].first.cmds[0];
    expect(c.words).toEqual([[{ t: 'lit', v: 'cat' }]]);
    expect(c.redirs[0]).toMatchObject({ fd: 0, op: '<<', heredoc: { body: 'line $X\n  two\n', quoted: true } });
    expect(c.redirs[1]).toMatchObject({ fd: 1, op: '>' });
  });
  it('unquoted and <<- delimiters', () => {
    expect(parse('cat <<EOF\na\nEOF')[0].first.cmds[0].redirs[0].heredoc).toEqual({ body: 'a\n', quoted: false });
    expect(parse('cat <<"END"\na\nEND')[0].first.cmds[0].redirs[0].heredoc?.quoted).toBe(true);
    expect(parse('cat <<\\EOF\na\nEOF')[0].first.cmds[0].redirs[0].heredoc?.quoted).toBe(true);
    expect(parse('cat <<-EOF\n\t\ta\n\tb\n\tEOF')[0].first.cmds[0].redirs[0].heredoc).toEqual({ body: 'a\nb\n', quoted: false });
  });
  it('is incomplete until the delimiter line arrives', () => {
    const e = err("cat << 'EOF'");
    expect(e).toBeInstanceOf(Incomplete);
    expect((e as Incomplete).heredoc).toBe('EOF');
    expect(err("cat << 'EOF'\nserver {\n}")).toBeInstanceOf(Incomplete);
    expect(err('cat <<EOF\n EOF')).toBeInstanceOf(Incomplete); // the delimiter must be alone on its line
  });
  it('commands after the delimiter still run, and a pipe on the first line works', () => {
    const s = parse('cat <<EOF | wc -l\na\nb\nEOF\necho done');
    expect(s).toHaveLength(2);
    expect(s[0].first.cmds).toHaveLength(2);
    expect(s[0].first.cmds[0].redirs[0].heredoc?.body).toBe('a\nb\n');
  });
  it('a missing delimiter word is a syntax error', () => {
    expect((err('cat <<') as ParseError).detail).toBe("syntax error near unexpected token `newline'");
  });
  it('here-strings', () => {
    expect(parse("cat <<< 'hi there'")[0].first.cmds[0].redirs[0]).toEqual({ fd: 0, op: '<<<', target: [{ t: 'sq', v: 'hi there' }] });
  });
});

describe('here-documents: running', () => {
  it('cat > file with a quoted delimiter keeps $VAR literal', async () => {
    const { run, m } = await lab();
    const r = await run("cat << 'EOF' > /root/server.js\nconst port = $PORT;\nconsole.log(`up ${port}`);\nEOF");
    expect(r).toEqual({ out: '', exit: 0 });
    expect(m.fs.readFile('/root/server.js', ROOT)).toBe('const port = $PORT;\nconsole.log(`up ${port}`);\n');
  });
  it('an unquoted delimiter expands variables and $(...)', async () => {
    const { run } = await lab();
    expect((await run('NAME=lab\ncat <<EOF\nhi $NAME $(echo x) \\$HOME\nEOF')).out).toBe('hi lab x $HOME\n');
  });
  it('cat > file << EOF (redirect first)', async () => {
    const { run, m } = await lab();
    await run('cat > /root/a.txt << EOF\none\nEOF');
    expect(m.fs.readFile('/root/a.txt', ROOT)).toBe('one\n');
  });
  it('tee writes the file and echoes', async () => {
    const { run, m } = await lab();
    expect((await run("tee /root/t.txt << 'EOF'\nx\nEOF")).out).toBe('x\n');
    expect(m.fs.readFile('/root/t.txt', ROOT)).toBe('x\n');
  });
  it('sudo tee into a root-owned file with > /dev/null', async () => {
    const { run: r2, m: m2 } = await lab();
    await r2('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    await r2('usermod -aG sudo deploy');
    m2.fs.mkdir('/etc/nginx/sites-available', ROOT, { parents: true });
    await r2('su - deploy');
    const out = await r2("sudo tee /etc/nginx/sites-available/first_api > /dev/null << 'EOF'\nserver {\n    listen 80;\n}\nEOF", ['pw']);
    expect(out.exit).toBe(0);
    expect(out.out).not.toContain('server {');
    expect(m2.fs.readFile('/etc/nginx/sites-available/first_api', ROOT)).toBe('server {\n    listen 80;\n}\n');
  });
  it('without sudo the redirect to a root-owned file is refused', async () => {
    const { run } = await lab({ user: 'deploy' });
    const r = await run("tee /etc/x.conf << 'EOF'\na\nEOF");
    expect(r.out).toContain('tee: /etc/x.conf: Permission denied');
  });
  it('pipes the body through the next command', async () => {
    const { run } = await lab();
    expect((await run('cat <<EOF | grep b\na\nb\nEOF')).out).toBe('b\n');
  });
  it('here-strings feed one line', async () => {
    const { run } = await lab();
    expect((await run("X=hi; cat <<< \"$X there\"")).out).toBe('hi there\n');
  });
});

describe('here-documents: reading from the terminal', () => {
  const feeder = (lines: (string | null)[]) => { const prompts: string[] = []; return { prompts, read: async (p: string) => { prompts.push(p); return lines.shift() ?? null; } }; };
  it('asks for "> " lines until the delimiter', async () => {
    const f = feeder(["cat << 'EOF' > f", 'a \\', 'b', 'EOF', 'ls']);
    expect(await readCommand(f.read, '$ ')).toBe("cat << 'EOF' > f\na \\\nb\nEOF");
    expect(f.prompts).toEqual(['$ ', '> ', '> ', '> ']);
  });
  it('Ctrl+C cancels the whole command', async () => {
    const f = feeder(['cat <<EOF', 'a', null]);
    expect(await readCommand(f.read, '$ ')).toBeNull();
  });
  it('Ctrl+D ends the body with bash\'s warning and still runs it', async () => {
    let out = '';
    const f = feeder(['cat <<EOF', 'a', null]);
    const r = await readCommand(f.read, '$ ', { eof: () => true, write: (s) => { out += s; }, fmt: (d) => '-bash: ' + d });
    expect(out).toBe("-bash: warning: here-document at line 1 delimited by end-of-file (wanted `EOF')\n");
    expect(parse(r!)[0].first.cmds[0].redirs[0].heredoc?.body).toBe('a\n');
  });

  it('a pasted block runs as one command (nothing runs line by line)', async () => {
    const { sh, tty, m, log } = await lab();
    m.fs.mkdir('/etc/nginx/sites-available', ROOT, { parents: true });
    let out = '';
    const ed = new LineEditor((s) => { out += s; }, { history: sh.history(), complete: async () => [] });
    tty.write = (s: string) => { out += s; };
    ed.feed("\x1b[200~sudo tee /etc/nginx/sites-available/first_api > /dev/null << 'EOF'\r\nserver {\r\n\tlisten 80;\r\n}\r\nEOF\r\necho next\x1b[201~\r");
    for (let i = 0; i < 2; i++) {
      const line = await readCommand((p) => ed.read(p), '$ ');
      await sh.runLine(line!);
    }
    expect(m.fs.readFile('/etc/nginx/sites-available/first_api', ROOT)).toBe('server {\n\tlisten 80;\n}\n');
    expect(out).not.toContain('command not found');
    expect(log.map((l) => l.exit)).toEqual([0, 0]);
    expect(log[1].line).toBe('echo next');
  });

  it('history keeps a here-document on several lines', () => {
    expect(flattenHistory('cat <<EOF\na\nEOF')).toBe('cat <<EOF\na\nEOF');
    expect(flattenHistory('echo a\necho b')).toBe('echo a; echo b');
  });
});
