// The "Lab limits" popup (حدود المختبر): pure view model in both languages. The numbers come from core/limits.ts.
import { REPO_MAX_FILES, REPO_MAX_TEXT, OUTPUT_CAP, fmtBytes, limitMb, repoOverflow, type RepoSize } from '../core/limits';
import { I18N, fmt, type Lang } from './i18n';

/**
 * Why the popup opened by itself (none: the student opened it from the panel). `state_too_large`: the browser refused
 * to save the lab. `repo_too_large`: only raised when a repository fetcher is plugged in (this build has none).
 */
export type LimitReason = 'repo_too_large' | 'state_too_large';
export const LIMIT_REASONS: LimitReason[] = ['repo_too_large', 'state_too_large'];
/** Details for the intro: the repository sizes, or (state_too_large) the largest files. */
export interface LimitInfo extends Omit<RepoSize, 'files'> {
  files?: number | { path: string; size: number }[];
}
export interface LimitItem { id: 'state' | 'output'; name: string; value: string; reached: string; todo: string }
export interface LimitsView {
  title: string; lead: string; intro: string | null; reachedLabel: string; todoLabel: string;
  items: LimitItem[]; simulatedTitle: string; simulated: string[]; close: string; gotIt: string;
}

const num = (n: number) => n.toLocaleString('en-US');
const V = { files: REPO_MAX_FILES, text: limitMb(REPO_MAX_TEXT), out: num(OUTPUT_CAP) };

const EN = {
  lead: 'The lab feels like a real Ubuntu server, but it\'s a simulation running inside your browser, not a real server. '
    + 'Your work is saved in this browser only. Here\'s each limit, what happens if you reach it, and what you can do.',
  reachedLabel: 'When you reach it:',
  todoLabel: 'What you can do:',
  items: [
    ['state', 'Saving the lab in this browser', 'the browser\'s storage for this site (usually a few MB)',
      'The browser refuses to save more. The lab keeps working, but new changes are not saved. The lab shows you the '
      + 'largest files, so you can see what takes the space.',
      'Delete large files you no longer need (for example big logs or downloads) with rm. Saving starts again by itself '
      + 'once the lab is small enough.'],
    ['output', 'Output of a single command', `${V.out} characters`,
      'The lab stops showing more output at that point and prints "[lab] output truncated".',
      'Narrow the output down, for example with head, tail, grep or less.'],
  ],
  simulatedTitle: 'Simulated, not real',
  simulated: [
    'No real website appears on the internet. You see the result in the terminal, for example with curl http://localhost.',
    'App code inside Node or containers is not really executed. The lab answers from the built index.html or with a placeholder page.',
    'certbot cannot get a real certificate, because the lab server has no real domain.',
    'In a Dockerfile, RUN steps other than npm are skipped, with a [lab] note that says so.',
    'Files you create inside containers are not kept after you reload the page.',
  ],
  close: 'Close',
  gotIt: 'Got it',
  intro: {
    repo_too_large: 'This repository is too big for the lab{found}. The lab is a simulation inside your browser, not a real server, so it copies every file '
      + `into the page and can only take small repositories (up to ${V.files} files and ${V.text} MB of text). `
      + 'Try a smaller one: an index.html and a few files works great.',
    state_too_large: 'Your browser couldn\'t save the lab: its storage for this site is full.{files} The lab keeps working, '
      + 'but new changes aren\'t saved until you delete a few big files you don\'t need.',
  },
  found: { files: ' (it has more than {n} files)', text: ' (it has at least {n} MB of text)', download: ' (its download is {n} MB)' },
  filesLead: ' The largest files are: {list}.',
  sep: ', ',
};

const AR: typeof EN = {
  lead: 'المختبر بيشبه خادم Ubuntu حقيقي، بس هو محاكاة شغّالة جوّا متصفحك، مو خادم حقيقي. '
    + 'وشغلك بينحفظ في هذا المتصفح بس. هون كل حدّ، وشو بيصير إذا وصلتله، وشو فيك تعمل.',
  reachedLabel: 'عند بلوغه:',
  todoLabel: 'ما يمكنك فعله:',
  items: [
    ['state', 'حفظ المختبر في هذا المتصفح', 'مساحة التخزين التي يمنحها المتصفح لهذا الموقع (عادةً بضعة ميغابايت)',
      'يرفض المتصفح حفظ المزيد. ويستمر المختبر في العمل، لكن التغييرات الجديدة لا تُحفظ. ويعرض لك المختبر أكبر الملفات حتى تعرف ما الذي يشغل المساحة.',
      'احذف الملفات الكبيرة التي لم تعد تحتاج إليها (مثل السجلات أو التنزيلات الكبيرة) باستخدام الأمر rm. '
      + 'وسيعود الحفظ تلقائياً عندما يصغر حجم المختبر بما يكفي.'],
    ['output', 'مخرجات أمر واحد', `${V.out} حرف`,
      'يتوقف المختبر عن عرض المزيد من المخرجات عند هذا الحدّ، ويطبع العبارة ‎"[lab] output truncated".',
      'قلّل المخرجات، مثلاً باستخدام head أو tail أو grep أو less.'],
  ],
  simulatedTitle: 'ما يحاكيه المختبر ولا يحدث فعلاً',
  simulated: [
    'لا يظهر موقع حقيقي على الإنترنت، بل ترى النتيجة في الطرفية، مثلاً باستخدام curl http://localhost.',
    'لا تُنفَّذ شيفرة التطبيقات داخل Node أو الحاويات فعلياً، بل يردّ المختبر من ملف index.html المبني أو بصفحة بديلة.',
    'لا يستطيع certbot الحصول على شهادة حقيقية، لأن خادم المختبر لا يملك نطاقاً (دومين) حقيقياً.',
    'في ملف Dockerfile تُتخطّى خطوات RUN غير المتعلقة بـ npm، مع ملاحظة ‎[lab] توضّح ذلك.',
    'الملفات التي تنشئها داخل الحاويات لا تبقى بعد إعادة تحميل الصفحة.',
  ],
  close: 'إغلاق',
  gotIt: 'حسناً، فهمت',
  intro: {
    repo_too_large: 'هالمستودع أكبر من يلي بيتحمّله المختبر{found}. المختبر محاكاة جوّا متصفحك ومو خادم حقيقي، فبينسخ كل الملفات للصفحة '
      + `وما بيتحمّل غير المستودعات الصغيرة (لحد ${V.files} ملف و${V.text} ميغابايت من النصوص). `
      + 'جرّب مستودع أصغر: ملف index.html مع كم ملف تاني بيمشي تمام.',
    state_too_large: 'ما قدر المتصفح يحفظ المختبر، لأن مساحة التخزين لهذا الموقع امتلأت.{files} المختبر بيضل شغّال، '
      + 'بس التغييرات الجديدة ما بتنحفظ لحد ما تحذف كم ملف كبير ما عاد تحتاجه.',
  },
  found: { files: ' (فيه أكثر من {n} ملف)', text: ' (فيه ما لا يقل عن {n} ميغابايت من النصوص)', download: ' (حجم تنزيله {n} ميغابايت)' },
  filesLead: ' أكبر الملفات: {list}.',
  sep: '، ',
};

const TEXT: Record<Lang, typeof EN> = { en: EN, ar: AR };

/** "path (size)" list of the largest files, for the state_too_large texts. */
export function filesList(lang: Lang, files: { path: string; size: number }[]): string {
  return files.map((f) => `${f.path} (${fmtBytes(f.size)})`).join(TEXT[lang].sep);
}

function intro(lang: Lang, reason: LimitReason, info: LimitInfo): string {
  const t = TEXT[lang];
  if (reason === 'repo_too_large') {
    const o = repoOverflow({ ...info, files: typeof info.files === 'number' ? info.files : undefined });
    return fmt(t.intro.repo_too_large, { found: o ? fmt(t.found[o.what], { n: o.size }) : '' });
  }
  const files = Array.isArray(info.files) && info.files.length ? fmt(t.filesLead, { list: filesList(lang, info.files) }) : '';
  return fmt(t.intro.state_too_large, { files });
}

export function limitsView(lang: Lang, reason?: LimitReason, info: LimitInfo = {}): LimitsView {
  const t = TEXT[lang];
  return {
    title: I18N[lang].labLimits, lead: t.lead, intro: reason ? intro(lang, reason, info) : null, reachedLabel: t.reachedLabel, todoLabel: t.todoLabel,
    items: t.items.map(([id, name, value, reached, todo]) => ({ id: id as LimitItem['id'], name, value, reached, todo })),
    simulatedTitle: t.simulatedTitle, simulated: [...t.simulated], close: t.close, gotIt: t.gotIt,
  };
}
