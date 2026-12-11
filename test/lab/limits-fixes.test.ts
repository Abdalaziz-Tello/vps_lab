// Review fixes for the Lab limits popup: never steal keystrokes, texts, redaction of hyphenated flags, pm2 dump.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { LineEditor } from '../../src/lab/tty/line-editor';
import { AutoOpenQueue } from '../../src/lab/guide/auto-open';
import { limitsView } from '../../src/lab/guide/limits';
import { repoTooLargeNote } from '../../src/lab/core/limits';
import { redactSecrets, isSecretName } from '../../src/lab/sync/redact';
import { lab } from '../helpers/lab';

const editor = () => new LineEditor(() => undefined, { history: [], complete: async () => [] });

describe('LineEditor: when may a popup open', () => {
  it('atEmptyPrompt only at an empty command prompt; never at a secret or command prompt, nor while typing', () => {
    const ed = editor();
    expect(ed.atEmptyPrompt).toBe(false); // no read: a command is running
    void ed.read('$ ');
    expect(ed.atEmptyPrompt).toBe(true);
    ed.feed('ls');
    expect(ed.atEmptyPrompt).toBe(false);
    ed.feed('\x7f\x7f');
    expect(ed.atEmptyPrompt).toBe(true);
    ed.feed('\r');
    void ed.read('[sudo] password for ali: ', true);
    expect(ed.atEmptyPrompt).toBe(false);
    ed.feed('\r');
    void ed.read('Do you want to continue? [Y/n] ', false, true, true);
    expect(ed.atEmptyPrompt).toBe(false);
  });
  it('onIdle fires when an empty command prompt starts or the line becomes empty again', () => {
    const ed = editor();
    const seen: number[] = [];
    ed.onIdle(() => seen.push(1));
    void ed.read('$ ');
    expect(seen).toHaveLength(1);
    ed.feed('x');
    ed.feed('\x7f');
    expect(seen).toHaveLength(2);
    ed.feed('\r');
    void ed.read('Password: ', true);
    expect(seen).toHaveLength(2);
  });
});

describe('AutoOpenQueue', () => {
  afterEach(() => vi.useRealTimers());
  it('opens at once when idle, else waits; the latest request wins; retries until allowed', () => {
    vi.useFakeTimers();
    let ok = false;
    const opened: string[] = [];
    const q = new AutoOpenQueue<string>(() => ok, (x) => opened.push(x), 300);
    q.request('a');
    q.request('b');
    expect(opened).toEqual([]);
    vi.advanceTimersByTime(900);
    expect(opened).toEqual([]);
    ok = true;
    vi.advanceTimersByTime(300);
    expect(opened).toEqual(['b']);
    vi.advanceTimersByTime(3000);
    expect(opened).toEqual(['b']);
    q.request('c');
    expect(opened).toEqual(['b', 'c']);
  });
  it('flush() (prompt became idle) opens the pending one without waiting for the timer', () => {
    vi.useFakeTimers();
    let ok = false;
    const opened: string[] = [];
    const q = new AutoOpenQueue<string>(() => ok, (x) => opened.push(x), 10_000);
    q.request('a');
    ok = true;
    q.flush();
    expect(opened).toEqual(['a']);
    expect(q.pending).toBe(false);
  });
});

describe('texts after review', () => {
  it('Arabic wording', () => {
    const v = limitsView('ar');
    expect(v.simulatedTitle).toBe('ما يحاكيه المختبر ولا يحدث فعلاً');
    const all = JSON.stringify([v, limitsView('ar', 'repo_too_large', {}), limitsView('ar', 'state_too_large')]);
    expect(all).not.toContain('خادم محاكى');
    expect(all).not.toContain('بشكل طبيعي');
    expect(limitsView('ar', 'repo_too_large', {}).intro!.endsWith('جرّب مستودع أصغر: ملف index.html مع كم ملف تاني بيمشي تمام.')).toBe(true);
  });
  it('"at least X MB" rounds up, so it never equals the limit', () => {
    expect(repoTooLargeNote({ files: 3, bytes: 2 * 1024 * 1024 + 10 })).toContain('at least 2.1 MB of text');
  });
});

describe('redaction after review', () => {
  it('hyphenated flags are normalised before the name check', () => {
    expect(redactSecrets('curl --api-key=abc https://x.test')).toEqual({ line: 'curl --api-key=[secret] https://x.test', secrets: ['abc'] });
    expect(redactSecrets('tool --access-key=AK1 --auth-token=t2').secrets).toEqual(['AK1', 't2']);
    expect(redactSecrets('npm run build --log-level=info --dry-run=true')).toEqual({ line: 'npm run build --log-level=info --dry-run=true', secrets: [] });
  });
  it('SSH_AUTH_SOCK stays plain', () => {
    expect(isSecretName('SSH_AUTH_SOCK')).toBe(false);
    expect(redactSecrets('export SSH_AUTH_SOCK=/tmp/agent.1').secrets).toEqual([]);
  });
});

describe('pm2 save', () => {
  it('writes [secret] for secret-named env values in dump.pm2', async () => {
    const l = await lab();
    l.m.installPackage('nodejs');
    l.m.installPackage('npm');
    await l.run('npm install -g pm2');
    l.m.s.pm2.push({ name: 'api', script: 'server.js', cwd: '/root', port: 3000, status: 'online', restarts: 0, id: 0,
      env: { DB_PASSWORD: 'Leak9', PORT: '3000' } });
    expect((await l.run('pm2 save')).out).toContain('Successfully saved');
    const dump = l.m.fs.readFile('/root/.pm2/dump.pm2', { uid: 0, gid: 0, groups: [0] });
    expect(dump).not.toContain('Leak9');
    expect(JSON.parse(dump)[0].env).toEqual({ DB_PASSWORD: '[secret]', PORT: '3000' });
  });
});
