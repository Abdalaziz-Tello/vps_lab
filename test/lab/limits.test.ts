// The "Lab limits" popup: one source for the numbers, bilingual texts, and the repo-too-large event from `git clone`.
import { describe, it, expect, afterEach } from 'vitest';
import { lab } from '../helpers/lab';
import {
  REPO_MAX_FILES, REPO_MAX_TEXT, REPO_MAX_DOWNLOAD, OUTPUT_CAP, onLabLimit, repoTooLargeNote, type LabLimitEvent,
} from '../../src/lab/core/limits';
import { limitsView, LIMIT_REASONS } from '../../src/lab/guide/limits';
import { noticeText, noticeRole } from '../../src/lab/ui/texts';

const AR = /[؀-ۿ]/;

describe('limit numbers', () => {
  it('match the documented values', () => {
    expect([REPO_MAX_FILES, REPO_MAX_TEXT, REPO_MAX_DOWNLOAD, OUTPUT_CAP]).toEqual([300, 2 * 1024 * 1024, 8 * 1024 * 1024, 200_000]);
  });
});

describe('repoTooLargeNote (the English [lab] line)', () => {
  it('too many files: found vs limit, and a smaller repo with index.html suggested', () => {
    const s = repoTooLargeNote({ files: 301, bytes: 1000 });
    expect(s).toBe('this repository is too big for the lab: it has more than 300 files. The lab copies repositories of up to 300 files '
      + 'and 2 MB of text (8 MB download). Try a smaller one, e.g. a simple site with index.html and a few files.');
  });
  it('too much text and too big a download', () => {
    expect(repoTooLargeNote({ files: 12, bytes: 2_600_000 })).toContain('it has at least 2.5 MB of text.');
    expect(repoTooLargeNote({ files: 0, bytes: 0, compressed: 12 * 1024 * 1024 })).toContain('its download is 12 MB.');
  });
  it('no counts (older server): still the limits and the suggestion', () => {
    expect(repoTooLargeNote({})).toMatch(/^this repository is too big for the lab\. The lab copies .*300 files.*index\.html/);
  });
});

describe('git clone of a too-large repository', () => {
  let off: (() => void) | null = null;
  afterEach(() => { off?.(); off = null; });
  it('prints the [lab] line and raises one repo_too_large event for the page', async () => {
    const l = await lab();
    l.m.installPackage('git');
    l.m.fetchRepo = async () => ({ ok: false, error: 'too_large', files: 301, bytes: 5000 });
    const got: LabLimitEvent[] = [];
    off = onLabLimit((e) => got.push(e));
    const r = await l.run('git clone https://github.com/o/big');
    expect(r.exit).toBe(128);
    expect(r.out).toContain('[lab] this repository is too big for the lab: it has more than 300 files.');
    expect(got).toEqual([{ kind: 'repo_too_large', files: 301, bytes: 5000 }]);
  });
  it('other failures raise nothing', async () => {
    const l = await lab();
    l.m.installPackage('git');
    l.m.fetchRepo = async () => ({ ok: false, error: 'unavailable', reason: 'offline' });
    const got: LabLimitEvent[] = [];
    off = onLabLimit((e) => got.push(e));
    await l.run('git clone https://github.com/o/r');
    expect(got).toEqual([]);
  });
});

describe('limitsView (popup model)', () => {
  it('lists the same limits in both languages, with the real numbers', () => {
    const en = limitsView('en'), ar = limitsView('ar');
    expect(en.items.map((i) => i.id)).toEqual(['state', 'output']);
    expect(ar.items.map((i) => i.id)).toEqual(en.items.map((i) => i.id));
    expect(en.intro).toBeNull();
    expect(JSON.stringify(en)).toContain('200,000');
    expect(JSON.stringify(ar)).toContain('200,000');
    for (const i of ar.items) for (const s of [i.name, i.value, i.reached, i.todo]) expect(AR.test(s), s).toBe(true);
    expect(en.title).toBe('Lab limits');
    expect(ar.title).toBe('حدود المختبر');
    expect(en.simulated).toHaveLength(5);
    expect(ar.simulated).toHaveLength(5);
    expect(en.lead).toMatch(/inside your browser/);
    expect(ar.lead).toMatch(/محاكاة/);
  });
  it('mentions no account, contact, Telegram, daily quota or free plan', () => {
    const all = JSON.stringify([limitsView('en'), limitsView('ar'), ...LIMIT_REASONS.flatMap((r) => [limitsView('en', r), limitsView('ar', r)])]);
    expect(all).not.toMatch(/telegram|تيليجرام|account|حسابك|@\w|per day|free plan|instructor|المدرّب|00:00 UTC/i);
  });
  it('each reason has an intro in both languages that explains what happened', () => {
    for (const r of LIMIT_REASONS) {
      const en = limitsView('en', r, {}), ar = limitsView('ar', r, {});
      expect(en.intro && en.intro.length, r).toBeGreaterThan(40);
      expect(AR.test(ar.intro ?? ''), r).toBe(true);
    }
  });
  it('repo_too_large explains the simulation, gives the count found and suggests index.html', () => {
    const en = limitsView('en', 'repo_too_large', { files: 301, bytes: 10 }).intro!;
    expect(en).toMatch(/inside your browser/);
    expect(en).toContain('more than 300 files');
    expect(en).toContain('index.html');
    const ar = limitsView('ar', 'repo_too_large', { files: 12, bytes: 2_600_000 }).intro!;
    expect(ar).toContain('مو خادم حقيقي');
    expect(ar).toContain('2.5 ميغابايت');
    expect(ar).toContain('index.html');
  });
  it('state_too_large says the browser could not save and lists the largest files', () => {
    const info = { files: [{ path: '/root/big.log', size: 600_000 }] };
    expect(limitsView('en', 'state_too_large', info).intro).toContain('/root/big.log (586 KB)');
    expect(limitsView('en', 'state_too_large', info).intro).toMatch(/browser couldn't save/);
    expect(limitsView('ar', 'state_too_large', info).intro).toContain('/root/big.log (586 KB)');
  });
});

describe('notices for limits', () => {
  it('state_too_large points to the popup', () => {
    expect(noticeText('state_too_large', 'en')).toContain('Lab limits');
    expect(noticeText('state_too_large', 'ar')).toContain('حدود المختبر');
    expect(noticeRole('state_too_large')).toBe('alert');
  });
});
