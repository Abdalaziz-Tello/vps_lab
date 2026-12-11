import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { panelModel } from '../../src/lab/guide/panel';
import { I18N } from '../../src/lab/guide/i18n';
import { STAGE1 } from '../../src/lab/guide/steps-stage1';

const ok = { exit: 0, stderr: '' };

describe('panelModel', () => {
  it('fresh machine, English', async () => {
    const { m } = await lab();
    const v = panelModel(m, 'en', ok);
    expect(v.progress).toEqual({ n: 0, total: 11 });
    expect(v.steps).toHaveLength(11);
    expect(v.steps[0]).toMatchObject({ id: 's1.update', state: 'current' });
    expect(v.steps[0].hints).toContain('apt update');
    expect(v.steps[1].state).toBe('todo');
    expect(v.steps[1].hints).toBeUndefined();
    expect(v.user).toBe('root');
    expect(v.cwd).toBe('/root');
    expect(v.whatHappened).toBeNull();
    expect(v.lockoutBanner).toBeNull();
    expect(v.showConsole).toBe(false);
    expect(v.complete).toBe(false);
    expect(v.end).toBeNull();
    expect(v.sheetLabel).toBe('Stage 1 · 0/11 ▲');
  });

  it('Arabic strings come from the dictionary', async () => {
    const { m } = await lab();
    const v = panelModel(m, 'ar', ok);
    expect(v.stageTitle).toBe(I18N.ar.stage1);
    expect(v.steps[0].title).toMatch(/[؀-ۿ]/);
    expect(v.sheetLabel).toBe('المرحلة 1 · 0/11 ▲');
    expect(Object.keys(I18N.ar).sort()).toEqual(Object.keys(I18N.en).sort());
  });

  it('done steps are marked and the first undone one is current', async () => {
    const { m, run } = await lab();
    await run('apt update');
    const v = panelModel(m, 'en', ok);
    expect(v.progress.n).toBe(1);
    expect(v.steps[0].state).toBe('done');
    expect(v.steps[1].state).toBe('current');
    expect(v.steps[1].hints).toEqual(expect.arrayContaining(['apt upgrade -y']));
  });

  it('what happened shows after a failed command and hides after success', async () => {
    const { m } = await lab();
    const bad = panelModel(m, 'en', { exit: 127, stderr: 'bash: foo: command not found\n' });
    expect(bad.whatHappened?.text).toMatch(/foo|command/i);
    const good = panelModel(m, 'en', { exit: 0, stderr: '' });
    expect(good.whatHappened).toBeNull();
    const none = panelModel(m, 'ar', { exit: 1, stderr: 'zzz unknowable' });
    expect(none.whatHappened).toBeNull();
  });

  it('a 502 body from curl (exit 0) still explains', async () => {
    const { m } = await lab();
    const v = panelModel(m, 'en', { exit: 0, stderr: '<html><head><title>502 Bad Gateway</title></head>' });
    expect(v.whatHappened?.text).toMatch(/app|backend|proxy/i);
  });

  it('lockout: ufw active, ssh blocked -> banner, step reason, no console button yet', async () => {
    const { m, run } = await lab();
    await run('ufw enable', ['y']);
    const v = panelModel(m, 'ar', ok);
    expect(v.lockoutBanner).toContain('الجدار الناري مفعّل لكن منفذ SSH غير مسموح');
    expect(v.showConsole).toBe(false);
    const ufw = v.steps.find((s) => s.id === 's1.ufw')!;
    expect(ufw.reason).toContain('منفذ SSH غير مسموح');
  });

  it('after the student really got locked out the console button shows', async () => {
    const { m, run, sh } = await lab();
    await run('ufw enable', ['y']);
    await run('exit');
    expect(sh.closed).toBe(true);
    const { tryReconnect } = await import('../../src/lab/commands/ssh');
    expect(tryReconnect(m).ok).toBe(false);
    const v = panelModel(m, 'en', ok);
    expect(v.showConsole).toBe(true);
    expect(v.consoleNote).toMatch(/web console/i);
    sh.reconnect('root', { console: true });
    await run('ufw allow 22/tcp');
    const w = panelModel(m, 'en', ok);
    expect(w.showConsole).toBe(false);
    expect(w.lockoutBanner).toBeNull();
  });

  it('guided path ends in an sshd lockout: console offered with an sshd-specific note', async () => {
    const { m, run, sh } = await lab();
    await run('useradd -m -s /bin/bash -G sudo deploy');
    await run('passwd deploy', ['hunter22pw', 'hunter22pw']);
    await run('su - deploy');
    await run('ssh-keygen -q -N "" -f ~/.ssh/id_ed25519 && cat ~/.ssh/id_ed25519.pub >> ~/.ssh/authorized_keys');
    await run("sudo sed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config", ['hunter22pw']);
    await run('sudo systemctl restart ssh');
    await run('exit'); // back to root
    await run('exit'); // session closed
    expect(sh.closed).toBe(true);
    const { tryReconnect } = await import('../../src/lab/commands/ssh');
    const c = tryReconnect(m);
    expect(c).toMatchObject({ ok: false, blockedBy: 'sshd' });
    expect(m.s.events.some((e) => e.t === 'disconnect' && e.reason === 'sshd')).toBe(true);
    const en = panelModel(m, 'en', ok);
    expect(en.showConsole).toBe(true);
    expect(en.lockoutBanner).toBeNull(); // the firewall is fine
    expect(en.consoleNote).toMatch(/web console/i);
    expect(en.consoleNote).toMatch(/ssh/i);
    expect(en.consoleNote).not.toMatch(/firewall/i);
    const ar = panelModel(m, 'ar', ok);
    expect(ar.showConsole).toBe(true);
    expect(ar.consoleNote).toMatch(/[\u0600-\u06FF]/);
    expect(ar.consoleNote).not.toBe(I18N.ar.consoleNote);
    expect(ar.consoleNote).toContain('فهي تعمل دون ssh');
    sh.reconnect('root', { console: true });
    await run('whoami');
    expect(panelModel(m, 'en', ok).showConsole).toBe(false);
  });

  it('status line number is the index of the current step', async () => {
    const { m, run } = await lab();
    // jump ahead: nginx steps done out of order, user/sudo still missing
    await run('apt install -y nginx');
    const v = panelModel(m, 'en', ok);
    expect(v.progress.n).toBeGreaterThan(0);
    expect(v.status).toMatch(/^Step 1 of 11: Update/);
  });

  it('s1.verify lists curl -I localhost first', async () => {
    const { m } = await lab();
    const { STAGE1 } = await import('../../src/lab/guide/steps-stage1');
    expect(STAGE1.find((s) => s.id === 's1.verify')!.hints[0]).toBe('curl -I localhost');
    void m;
  });

  it('sticky warnings appear on done steps', async () => {
    const { m, run } = await lab();
    await run('apt install -y nginx');
    panelModel(m, 'en', ok); // ticks s1.nginxrun
    await run('systemctl stop nginx');
    const v = panelModel(m, 'en', ok);
    const s = v.steps.find((x) => x.id === 's1.nginxrun')!;
    expect(s.state).toBe('done');
    expect(s.warning).toMatch(/no longer|stopped|not running/i);
  });

  it('reports current user and cwd from the session', async () => {
    const { m } = await lab({ user: 'bob' });
    const v = panelModel(m, 'en', ok);
    expect(v.user).toBe('bob');
    expect(v.cwd).toBe('/home/bob');
  });
});

describe('shell hook', () => {
  it('onCommand receives the terminal output of the command', async () => {
    const { Shell } = await import('../../src/lab/shell/exec');
    const { ScriptedTty } = await import('../../src/lab/tty/scripted-tty');
    const { Machine } = await import('../../src/lab/core/machine');
    const m = Machine.fresh();
    const seen: { exit: number; output: string }[] = [];
    const sh = new Shell(m, new ScriptedTty(), { onCommand: (_l, exit, _s, output) => { seen.push({ exit, output }); } });
    await sh.runLine('nosuchcmd');
    expect(seen[0].exit).toBe(127);
    expect(seen[0].output).toContain('command not found');
    await sh.runLine('true');
    expect(seen[1].output).toBe('');
  });
});

describe('panelModel: Stage 1 only, with an end state', () => {
  const STAGE2_TEXT = /stage 2|المرحلة (?:2|الثانية)|restart stage/i;
  const allText = (v: ReturnType<typeof panelModel>) => JSON.stringify(v);

  it('a fresh machine shows the 11 Stage 1 steps and nothing from Stage 2', async () => {
    const { m } = await lab();
    for (const lang of ['en', 'ar'] as const) {
      const v = panelModel(m, lang, ok);
      expect(v.steps.map((s) => s.id)).toEqual(STAGE1.map((s) => s.id));
      expect(v.steps[0].id).toBe('s1.update');
      expect(v.steps[10].id).toBe('s1.verify');
      expect(v.steps.some((s) => s.id.startsWith('s2.'))).toBe(false);
      expect(allText(v)).not.toMatch(STAGE2_TEXT);
    }
  });

  it('every Stage 1 step text (both languages) and every panel string avoids Stage 2', () => {
    for (const s of STAGE1) {
      for (const lang of ['en', 'ar'] as const) {
        for (const text of [s.title[lang], s.body[lang], s.what[lang], s.why[lang], ...Object.values(s.hintNotes).map((n) => n[lang])]) {
          expect(text, `${s.id}/${lang}`).not.toMatch(STAGE2_TEXT);
        }
      }
    }
    for (const lang of ['en', 'ar'] as const) {
      for (const [k, text] of Object.entries(I18N[lang])) expect(text, `${lang}.${k}`).not.toMatch(STAGE2_TEXT);
    }
  });

  it('once every Stage 1 check passes the panel is complete, with the end texts', async () => {
    const { m } = await lab();
    for (const s of STAGE1) m.s.progress[s.id] = 1;
    const en = panelModel(m, 'en', ok);
    expect(en.complete).toBe(true);
    expect(en.progress).toEqual({ n: 11, total: 11 });
    expect(en.steps.every((s) => s.state === 'done')).toBe(true);
    expect(en.steps.some((s) => s.id.startsWith('s2.'))).toBe(false);
    expect(en.end).toEqual({ title: 'Stage 1 complete', body: I18N.en.stage1CompleteBody });
    expect(en.end!.body).toMatch(/explore/i);
    const ar = panelModel(m, 'ar', ok);
    expect(ar.end).toEqual({ title: 'اكتملت المرحلة الأولى', body: I18N.ar.stage1CompleteBody });
    expect(ar.end!.body).toMatch(/[\u0600-\u06FF]/);
    expect(I18N.en.stage1Complete).toBe('Stage 1 complete');
    expect(I18N.ar.stage1Complete).toBe('اكتملت المرحلة الأولى');
    expect(allText(en)).not.toMatch(STAGE2_TEXT);
    expect(allText(ar)).not.toMatch(STAGE2_TEXT);
  });

  it('a done step that stops being true still warns after completion', async () => {
    const { m, run } = await lab();
    for (const s of STAGE1) m.s.progress[s.id] = 1;
    await run('ufw --force disable');
    const v = panelModel(m, 'en', ok);
    expect(v.complete).toBe(true);
    expect(v.steps.find((s) => s.id === 's1.ufw')?.warning).toBeTruthy();
  });
});
