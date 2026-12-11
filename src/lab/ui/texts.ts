// Texts of the lab around the guide (banners, toolbar, disconnect overlay). Pure, so they can be tested without a DOM.
// Terminal output stays English; everything here follows the `lang` attribute.
import type { Lang } from '../guide/i18n';
import type { Notice, NoticeInfo } from '../store';
import { filesList } from '../guide/limits';

export type NoticeKind = Notice;
export const NOTICE_KINDS: NoticeKind[] = ['reset_corrupt', 'state_too_large'];

const NOTICES: Record<Lang, Record<NoticeKind, string>> = {
  en: {
    reset_corrupt: 'We couldn\'t open your saved lab, so you\'re starting on a fresh server. Jump right in!',
    state_too_large: 'Your browser couldn\'t save the lab: its storage for this site is full. The lab keeps working, but new changes '
      + 'aren\'t saved. Delete a few big files you don\'t need and saving starts again. "Lab limits" in the guide panel has more.',
  },
  ar: {
    reset_corrupt: 'ما قدرنا نفتح مختبرك المحفوظ، فبدأنا لك خادماً جديداً. تفضّل كمّل تدريبك!',
    state_too_large: 'ما قدر المتصفح يحفظ المختبر، لأن مساحة التخزين لهذا الموقع امتلأت. المختبر بيضل شغّال، بس التغييرات الجديدة ما بتنحفظ. '
      + 'احذف كم ملف كبير ما عاد تحتاجه ويرجع الحفظ. وفي «حدود المختبر» بلوحة الدليل تفاصيل أكثر.',
  },
};

export function noticeText(kind: NoticeKind, lang: Lang, info?: NoticeInfo): string {
  const base = NOTICES[lang][kind];
  if (kind !== 'state_too_large' || !info?.files?.length) return base;
  return `${base} ${lang === 'ar' ? 'أكبر الملفات:' : 'Largest files:'} ${filesList(lang, info.files)}`;
}

/** role="alert" for things the student must act on, role="status" for information. */
export function noticeRole(kind: NoticeKind): 'alert' | 'status' {
  return kind === 'state_too_large' ? 'alert' : 'status';
}

export const UI = {
  en: {
    dismiss: 'Dismiss',
    loading: 'Loading the lab…',
    loadFailed: 'The lab could not start. Reload the page and try again.',
    disconnected: 'The connection to the server was closed.',
    reconnect: 'Reconnect',
    rebooting: 'Server is rebooting…',
    reconnectFailed: 'Could not reconnect (see the terminal). Open the Provider console from the panel to fix the cause.',
    termLabel: 'Terminal of the practice server. Type commands here.',
    undo: 'Undo last command',
    undoLabel: 'Undo last command (the server goes back to how it was before you ran it)',
    undoNote: (line: string) => `↶ Undid: ${line}`,
  },
  ar: {
    dismiss: 'إغلاق',
    loading: 'جارٍ تحميل المختبر…',
    loadFailed: 'تعذّر تشغيل المختبر. أعد تحميل الصفحة وحاول مرة أخرى.',
    disconnected: 'أُغلق الاتصال بالخادم.',
    reconnect: 'إعادة الاتصال',
    rebooting: 'جارٍ إعادة تشغيل الخادم…',
    reconnectFailed: 'تعذّرت إعادة الاتصال (الخطأ ظاهر في الطرفية). افتح «لوحة المزوّد (Console)» من الجانب وأصلح السبب.',
    termLabel: 'طرفية الخادم التجريبي. اكتب الأوامر هنا.',
    undo: 'تراجع عن آخر أمر',
    undoLabel: 'تراجع عن آخر أمر (يرجع الخادم متل ما كان قبل ما تشغّله)',
    undoNote: (line: string) => `↶ تراجعنا عن: ${line}`,
  },
} as const;
