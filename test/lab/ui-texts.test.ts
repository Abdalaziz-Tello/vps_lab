import { describe, it, expect } from 'vitest';
import { noticeText, noticeRole, NOTICE_KINDS, UI } from '../../src/lab/ui/texts';

describe('noticeText', () => {
  it('has an English and an Arabic string for every kind', () => {
    for (const k of NOTICE_KINDS) {
      const en = noticeText(k, 'en'), ar = noticeText(k, 'ar');
      expect(en.length).toBeGreaterThan(10);
      expect(/[؀-ۿ]/.test(ar), k).toBe(true);
      expect(en).not.toBe(ar);
    }
  });
  it('covers every Notice kind the store raises', () => {
    expect([...NOTICE_KINDS].sort()).toEqual(['reset_corrupt', 'state_too_large']);
  });
  it('state_too_large lists the largest files when given', () => {
    const info = { files: [{ path: '/root/big.bin', size: 600_000 }, { path: '/var/log/x.log', size: 1500 }] };
    expect(noticeText('state_too_large', 'en', info)).toContain('/root/big.bin (586 KB)');
    expect(noticeText('state_too_large', 'ar', info)).toContain('/var/log/x.log (1.5 KB)');
    expect(noticeText('state_too_large', 'en')).not.toContain('/root');
  });
  it('state_too_large says the browser could not save, never an account', () => {
    expect(noticeText('state_too_large', 'en')).toMatch(/browser couldn't save/);
    expect(noticeText('state_too_large', 'en')).not.toMatch(/account/i);
    expect(noticeText('state_too_large', 'ar')).not.toContain('حسابك');
  });
  it('alerts for state_too_large; status for reset_corrupt', () => {
    expect(noticeRole('state_too_large')).toBe('alert');
    expect(noticeRole('reset_corrupt')).toBe('status');
  });
});

describe('UI strings', () => {
  it('identical keys in both languages', () => {
    expect(Object.keys(UI.ar).sort()).toEqual(Object.keys(UI.en).sort());
  });
  it('exact texts', () => {
    expect(UI.en.reconnectFailed).toBe('Could not reconnect (see the terminal). Open the Provider console from the panel to fix the cause.');
    expect(UI.ar.reconnectFailed).toBe('تعذّرت إعادة الاتصال (الخطأ ظاهر في الطرفية). افتح «لوحة المزوّد (Console)» من الجانب وأصلح السبب.');
    expect(UI.ar.rebooting).toBe('جارٍ إعادة تشغيل الخادم…');
  });
  it('no sign-in, bot or account texts are left', () => {
    const all = JSON.stringify([UI, NOTICE_KINDS.map((k) => [noticeText(k, 'en'), noticeText(k, 'ar')])]);
    expect(all).not.toMatch(/telegram|تيليجرام|bot|البوت|sign.?in|log ?out|account|حسابك/i);
  });
});
