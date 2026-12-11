// Panel strings. Terminal output is always English; only the panel follows the page language.
export type Lang = 'en' | 'ar';

const en = {
  panelLabel: 'Lab guide',
  stage1: 'Stage 1 · Set up and secure a new server',
  stageShort: 'Stage 1',
  progress: 'Progress',
  steps: 'Steps',
  statusStep: 'Step {n} of {total}: {title}',
  statusDone: 'Stage 1 complete. All {total} steps are done.',
  stage1Complete: 'Stage 1 complete',
  stage1CompleteBody: 'Your server is updated, has a sudo user with key login, no root login over SSH, a firewall, and nginx answering visitors. '
    + 'The server stays open: explore it freely, try other commands, break things and fix them. Press Reset environment to start over.',
  stateDone: 'done',
  stateCurrent: 'current step',
  stateTodo: 'not done yet',
  usefulNow: 'Useful commands now',
  copyHint: 'Click a command to copy it, then paste it in the terminal.',
  copied: 'Copied',
  notYet: 'Not yet:',
  warningPrefix: 'Warning:',
  warnNoLonger: 'This was done, but it is no longer true right now. Check it again.',
  whatHappened: 'What happened?',
  user: 'User',
  folder: 'Folder',
  reset: 'Reset environment',
  resetTitle: 'Reset the environment?',
  resetBody: 'The server goes back to a fresh install and your progress in the steps is cleared. Your command history is kept.',
  resetConfirm: 'Yes, reset',
  cancel: 'Cancel',
  console: 'Provider console',
  consoleNoteSshd: 'You cannot log in over SSH any more (for example root login is disabled and the new user has no working key, or ssh is not running). VPS providers offer a web console for exactly this: it does not use ssh. Open it, fix the cause (check `/etc/ssh/sshd_config` and `systemctl status ssh`), then exit.',
  consoleNote: 'You are locked out of SSH. VPS providers offer a web console for exactly this: it works even when the firewall blocks SSH. Open it, fix the rule (for example `ufw allow OpenSSH`), then exit.',
  lockoutTitle: 'Careful',
  toggleOpen: 'Show guide',
  toggleClose: 'Hide guide',
  labLimits: 'Lab limits',
  learnCards: 'Learning cards',
  whatTitle: 'What this step does',
  whyTitle: 'Why we need it',
  whatWhy: 'What and why',
} as const;

export type Key = keyof typeof en;

const ar: Record<Key, string> = {
  panelLabel: 'دليل المختبر',
  stage1: 'المرحلة 1 · تجهيز خادم جديد وتأمينه',
  stageShort: 'المرحلة 1',
  progress: 'التقدم',
  steps: 'الخطوات',
  statusStep: 'الخطوة {n} من {total}: {title}',
  statusDone: 'اكتملت المرحلة 1. أنجزت الخطوات الـ {total} كلها.',
  stage1Complete: 'اكتملت المرحلة الأولى',
  stage1CompleteBody: 'خادمك محدَّث، وفيه مستخدم بصلاحيات sudo يدخل بالمفتاح، ولا دخول لـ root عبر SSH، وفيه جدار ناري، وnginx يردّ على الزوار. '
    + 'يبقى الخادم مفتوحاً أمامك، فاستكشفه بحرية وجرّب أوامر أخرى واكسر فيه ما شئت ثم أصلحه. اضغط «إعادة ضبط البيئة» إذا أردت البدء من جديد.',
  stateDone: 'تمت',
  stateCurrent: 'الخطوة الحالية',
  stateTodo: 'لم تتم بعد',
  usefulNow: 'أوامر مفيدة الآن',
  copyHint: 'اضغط على أمر لنسخه ثم الصقه في الطرفية.',
  copied: 'تم النسخ',
  notYet: 'لم يتحقق بعد:',
  warningPrefix: 'تنبيه:',
  warnNoLonger: 'أُنجزت هذه الخطوة سابقاً لكنها لم تعد صحيحة الآن. افحصها من جديد.',
  whatHappened: 'ماذا حدث؟',
  user: 'المستخدم',
  folder: 'المجلد',
  reset: 'إعادة ضبط البيئة',
  resetTitle: 'هل تريد إعادة ضبط البيئة؟',
  resetBody: 'يعود الخادم إلى تثبيت جديد وتُمسح خطواتك المنجزة. يبقى سجل الأوامر كما هو.',
  resetConfirm: 'نعم، أعد الضبط',
  cancel: 'إلغاء',
  console: 'لوحة المزوّد (Console)',
  consoleNoteSshd: 'لم تعد تستطيع الدخول عبر SSH (مثلاً دخول root معطّل وليس للمستخدم الجديد مفتاح صالح، أو خدمة ssh متوقفة). يوفّر مزودو الخوادم لوحة ويب لهذه الحالة بالذات: فهي تعمل دون ssh. افتحها وأصلح السبب (افحص `/etc/ssh/sshd_config` و `systemctl status ssh`) ثم اخرج.',
  consoleNote: 'أُغلق عليك الدخول عبر SSH. يوفّر مزودو الخوادم لوحة ويب لهذه الحالة بالذات: تعمل حتى لو حجب الجدار الناري SSH. افتحها وأصلح القاعدة (مثل `ufw allow OpenSSH`) ثم اخرج.',
  lockoutTitle: 'انتبه',
  toggleOpen: 'عرض الدليل',
  toggleClose: 'إخفاء الدليل',
  labLimits: 'حدود المختبر',
  learnCards: 'بطاقات التعلّم',
  whatTitle: 'ماذا تفعل هذه الخطوة',
  whyTitle: 'لماذا نحتاج إليها',
  whatWhy: 'ماذا ولماذا',
};

export const I18N: Record<Lang, Record<Key, string>> = { en, ar };

export function fmt(s: string, vars: Record<string, string | number>): string {
  return s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''));
}
