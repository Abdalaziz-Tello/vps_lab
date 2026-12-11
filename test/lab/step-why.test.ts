import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { STAGE1 } from '../../src/lab/guide/steps-stage1';
import { panelModel } from '../../src/lab/guide/panel';
import { I18N } from '../../src/lab/guide/i18n';

const ARABIC = /[؀-ۿ]/;
const ok = { exit: 0, stderr: '' };
const sentences = (s: string) => s.split(/(?<=[.!?])\s+(?=[A-Z`"'])/).length;

describe('what / why of every step', () => {
  for (const s of STAGE1) {
    it(`${s.id}: bilingual what and why`, () => {
      for (const f of [s.what, s.why]) {
        expect(f.en.trim().length).toBeGreaterThan(40);
        expect(f.ar.trim().length).toBeGreaterThan(40);
        expect(f.ar).toMatch(ARABIC);
        expect(f.en).not.toMatch(ARABIC);
        expect(sentences(f.en)).toBeLessThanOrEqual(3);
      }
    });

    it(`${s.id}: every hint has a one-line note in both languages, and no stray notes`, () => {
      expect(Object.keys(s.hintNotes).sort()).toEqual([...s.hints].sort());
      for (const h of s.hints) {
        const n = s.hintNotes[h];
        expect(n.en.trim()).not.toBe('');
        expect(n.ar).toMatch(ARABIC);
        expect(n.en).not.toContain('\n');
        expect(n.ar).not.toContain('\n');
      }
    });
  }

  it('panel strings for the sections exist in both languages', () => {
    expect(I18N.en.whatTitle).toBe('What this step does');
    expect(I18N.en.whyTitle).toBe('Why we need it');
    expect(I18N.ar.whatTitle).toBe('ماذا تفعل هذه الخطوة');
    expect(I18N.ar.whyTitle).toBe('لماذا نحتاج إليها');
    expect(I18N.ar.whatWhy).toBe('ماذا ولماذا');
  });
});

describe('panelModel exposes what / why and hint notes', () => {
  it('current step: what, why and every hint with its note (English)', async () => {
    const { m } = await lab();
    const v = panelModel(m, 'en', ok);
    const cur = v.steps[0];
    const s = STAGE1[0];
    expect(cur).toMatchObject({ id: 's1.update', state: 'current', what: s.what.en, why: s.why.en });
    expect(cur.hintItems).toEqual(s.hints.map((h) => ({ cmd: h, note: s.hintNotes[h].en })));
    expect(cur.hintItems?.map((x) => x.cmd)).toEqual(cur.hints);
  });

  it('current step in Arabic; other steps carry what / why but no hints', async () => {
    const { m, run } = await lab();
    await run('apt update');
    const v = panelModel(m, 'ar', ok);
    const done = v.steps[0];
    const cur = v.steps[1];
    const todo = v.steps[2];
    expect(cur).toMatchObject({ id: 's1.upgrade', state: 'current', what: STAGE1[1].what.ar, why: STAGE1[1].why.ar });
    expect(cur.hintItems?.[0]).toEqual({ cmd: 'apt upgrade -y', note: STAGE1[1].hintNotes['apt upgrade -y'].ar });
    for (const x of [done, todo]) {
      expect(x.what).toMatch(ARABIC);
      expect(x.why).toMatch(ARABIC);
      expect(x.hintItems).toBeUndefined();
    }
    expect(done.state).toBe('done');
    expect(todo.state).toBe('todo');
  });
});
