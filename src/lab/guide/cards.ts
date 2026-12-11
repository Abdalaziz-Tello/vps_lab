// Learning cards (بطاقات التعلّم): short explanations of terminal behaviour that surprises beginners, shown once at the
// moment it happens and kept in a library in the panel. Pure: texts in both languages, triggers, and the seen-store.
import type { Lang } from './i18n';

export type CardId =
  | 'prompt' | 'password' | 'sudo-cache' | 'silence' | 'ctrl-c' | 'vim' | 'nano' | 'nginx-test'
  | 'permissions' | 'chmod-numbers' | 'localhost' | 'docker-ports' | 'case' | 'history' | 'placeholder' | 'ssh-perms';

export interface CardText { title: string; body: string[]; try?: string }
export interface Card extends CardText { id: CardId }

const EN: Record<CardId, CardText> = {
  prompt: {
    title: 'Reading the prompt',
    body: [
      'The line before your cursor is the prompt. In ali@lab:~$ the part before @ is the user you are logged in as, '
      + 'lab is the server\'s name, and ~ is the folder you are in (~ means your home folder).',
      'A $ at the end means a normal user. A # means root, the all-powerful administrator, so take extra care when you see it.',
    ],
    try: 'whoami',
  },
  password: {
    title: 'Why does nothing appear when I type my password?',
    body: [
      'This is normal, nothing is broken. Linux does not show passwords as you type them, not even as stars, '
      + 'so that someone looking at your screen cannot learn the password or even its length.',
      'Type the password as usual and press Enter. If you make a mistake, press Backspace or just press Enter and try again.',
    ],
  },
  'sudo-cache': {
    title: 'Why didn\'t sudo ask for my password this time?',
    body: [
      'sudo asks for your own password (not root\'s), to make sure it is really you sitting at the keyboard.',
      'After you enter it correctly, sudo remembers you for 15 minutes in this session, so you are not asked every time. '
      + 'sudo -k makes it forget at once.',
    ],
    try: 'sudo -k',
  },
  silence: {
    title: 'No output means success',
    body: [
      'Many Linux commands print nothing when they succeed. Silence is good news: if something had gone wrong, you would see an error.',
      'To check the result yourself, look at it: pwd shows where you are, ls -l lists files, and echo $? prints the exit code '
      + 'of the last command (0 means success).',
    ],
    try: 'echo $?',
  },
  'ctrl-c': {
    title: 'This command keeps running: how do I stop it?',
    body: [
      'Some commands (ping, tail -f, journalctl -f, logs -f) keep running until you stop them. Press Ctrl+C to stop the running command '
      + 'and get your prompt back.',
      'In a terminal, Ctrl+C means "stop", not "copy". To copy, select the text with the mouse, then right-click and choose Copy. Ctrl+D at an empty prompt logs you out.',
    ],
    try: 'ping -c 3 localhost',
  },
  vim: {
    title: 'How do I get out of vim?',
    body: [
      'vim has modes. It starts in normal mode, where keys are commands. Press i to start typing text, and Esc to go back to normal mode.',
      'To save and quit: press Esc, type :wq and press Enter. To quit without saving: Esc, then :q! and Enter. '
      + 'If vim feels hard, nano is simpler.',
    ],
  },
  nano: {
    title: 'Using nano',
    body: [
      'The bottom of nano lists its shortcuts. The ^ sign means the Ctrl key, so ^O means Ctrl+O.',
      'Ctrl+O saves (press Enter to keep the file name), Ctrl+X exits. If you exit with unsaved changes, nano asks: press Y to save or N to discard.',
    ],
  },
  'nginx-test': {
    title: 'Why test before reloading nginx?',
    body: [
      'nginx -t checks every configuration file without changing anything. "syntax is ok" and "test is successful" mean it is safe to reload.',
      'Always test before systemctl reload nginx. A reload with a broken file is refused, and a restart would stop your site. '
      + 'Testing first means your site keeps working while you fix mistakes.',
    ],
    try: 'sudo nginx -t',
  },
  permissions: {
    title: 'Why "Permission denied"?',
    body: [
      'Every file and folder has an owner, a group and permissions: r (read), w (write) and x (execute, or enter for a folder). '
      + 'ls -l shows them, and whoami shows who you are right now.',
      'If the file belongs to the system, run the command with sudo. If it should belong to you or to a service, change its owner '
      + 'with chown. Avoid chmod 777: it lets everyone change the file.',
    ],
    try: 'ls -l',
  },
  'chmod-numbers': {
    title: 'What do the numbers in chmod mean?',
    body: [
      'Each digit is a sum: r = 4, w = 2, x = 1. The three digits are for the owner, the group, then everyone else.',
      '755 = rwxr-xr-x (folders and programs), 644 = rw-r--r-- (normal files), 600 = rw------- (private files such as SSH keys).',
    ],
    try: 'ls -l',
  },
  localhost: {
    title: 'What is localhost?',
    body: [
      'localhost (127.0.0.1) means "this same machine". curl http://localhost asks the web server on this server, the same way a browser would.',
      'It is how you check a site from the server itself. In this lab there is no real internet, so curl is how you see your site.',
    ],
    try: 'curl -I http://localhost',
  },
  'docker-ports': {
    title: 'What does -p 8080:80 mean?',
    body: [
      'A container has its own network. -p host:container publishes a port: -p 8080:80 sends port 8080 on the server to port 80 inside the container.',
      'Without -p the app runs, but nothing outside the container can reach it. docker ps shows the published ports.',
    ],
    try: 'docker ps',
  },
  case: {
    title: 'Capital letters matter',
    body: [
      'Linux is case-sensitive: ls and LS are different commands, and File.txt and file.txt are different files. Commands are almost always lowercase.',
      'Tip: type the first letters and press Tab. The terminal completes the name for you and avoids typing mistakes.',
    ],
  },
  history: {
    title: 'Two keys that save time',
    body: [
      'The Up arrow brings back your previous commands, so you can run one again or fix a typo instead of typing it all.',
      'Tab completes command, file and folder names. Press it twice to see all the choices. history lists the commands you ran.',
    ],
    try: 'history',
  },
  placeholder: {
    title: 'Brackets in examples mean "put your value here"',
    body: [
      'In tutorials and answers, <...> and [...] mark a placeholder: you replace it with your own value, and the brackets go too. '
      + 'git clone <https://github.com/you/app.git> is typed as git clone https://github.com/you/app.git.',
      'In the terminal < and > are not decoration: they send a file into a command or its output into a file, so the command '
      + 'fails or creates a strange file. Square brackets in help texts mark an optional part.',
    ],
  },
  'ssh-perms': {
    title: 'SSH keys need strict owners and permissions',
    body: [
      'sshd checks who owns ~/.ssh and authorized_keys and who may write to them. If another user owns them, or the group or '
      + 'everyone else can write to them, a real server ignores the key (StrictModes) and the login fails.',
      'Give the folder to its user and close it, here for deploy (use your user\'s name): chown -R deploy:deploy /home/deploy/.ssh, '
      + 'then chmod 700 /home/deploy/.ssh and chmod 600 /home/deploy/.ssh/authorized_keys. A folder that root still owns works, '
      + 'but the user cannot add or change their own keys.',
    ],
    try: 'ls -la ~/.ssh',
  },
};

const AR: Record<CardId, CardText> = {
  prompt: {
    title: 'كيف تقرأ سطر الأوامر',
    body: [
      'السطر الذي يسبق المؤشر هو المِحَثّ (prompt). في ali@lab:~$ يكون ما قبل @ هو المستخدم الذي دخلتَ به، '
      + 'وlab اسم الخادم، و~ هو المجلد الذي أنت فيه (وتعني ~ مجلدك الرئيسي).',
      'تعني علامة $ في النهاية أنك مستخدم عادي، أما # فتعني أنك root، أي المدير صاحب الصلاحيات الكاملة، فكن أكثر حذراً حين تراها.',
    ],
    try: 'whoami',
  },
  password: {
    title: 'لماذا لا يظهر شيء حين أكتب كلمة المرور؟',
    body: [
      'هذا طبيعي تماماً وليس عطلاً. لا يعرض لينكس كلمات المرور أثناء كتابتها، ولا حتى على شكل نجوم، '
      + 'حتى لا يعرف من ينظر إلى شاشتك كلمة المرور ولا حتى عدد أحرفها.',
      'اكتب كلمة المرور كالمعتاد ثم اضغط Enter. وإن أخطأت فاضغط Backspace، أو اضغط Enter وحاول من جديد.',
    ],
  },
  'sudo-cache': {
    title: 'لماذا لم يطلب sudo كلمة المرور هذه المرة؟',
    body: [
      'يطلب sudo كلمة مرورك أنت (لا كلمة مرور root)، ليتأكد أنك أنت من يجلس أمام لوحة المفاتيح.',
      'وبعد أن تُدخلها صحيحة، يتذكّرك sudo مدة 15 دقيقة في هذه الجلسة، فلا يسألك في كل مرة. '
      + 'ويجعله الأمر sudo -k ينسى ذلك فوراً.',
    ],
    try: 'sudo -k',
  },
  silence: {
    title: 'عدم ظهور شيء يعني النجاح',
    body: [
      'كثير من أوامر لينكس لا تطبع شيئاً حين تنجح. فالصمت هنا خبر جيد: لو حدث خطأ لرأيت رسالة خطأ.',
      'ولتتحقق من النتيجة بنفسك انظر إليها: يعرض pwd مكانك الحالي، ويسرد ls -l الملفات، ويطبع echo $? رمز خروج آخر أمر '
      + '(0 يعني النجاح).',
    ],
    try: 'echo $?',
  },
  'ctrl-c': {
    title: 'هذا الأمر لا يتوقف: كيف أوقفه؟',
    body: [
      'بعض الأوامر (مثل ping وtail -f وjournalctl -f وlogs -f) تبقى تعمل حتى توقفها أنت. اضغط Ctrl+C لإيقاف الأمر الجاري '
      + 'والعودة إلى سطر الأوامر.',
      'في الطرفية يعني Ctrl+C «أوقف» لا «انسخ». وللنسخ حدّد النص بالفأرة ثم انقر بالزر الأيمن واختر «نسخ». أما Ctrl+D في سطر فارغ فيُخرجك من الجلسة.',
    ],
    try: 'ping -c 3 localhost',
  },
  vim: {
    title: 'كيف أخرج من vim؟',
    body: [
      'لمحرر vim أوضاع. يبدأ في الوضع العادي، وفيه تكون المفاتيح أوامر. اضغط i لتبدأ كتابة النص، وEsc للعودة إلى الوضع العادي.',
      'للحفظ والخروج: اضغط Esc ثم اكتب ‎:wq واضغط Enter. وللخروج دون حفظ: Esc ثم ‎:q! وEnter. '
      + 'وإن وجدت vim صعباً فالمحرر nano أبسط.',
    ],
  },
  nano: {
    title: 'استخدام nano',
    body: [
      'يعرض أسفل nano اختصاراته. وتعني العلامة ^ مفتاح Ctrl، فـ ^O تعني Ctrl+O.',
      'يحفظ Ctrl+O الملف (اضغط Enter لإبقاء اسمه)، ويُخرجك Ctrl+X. وإن خرجت دون حفظ التعديلات سيسألك nano: اضغط Y للحفظ أو N لتجاهلها.',
    ],
  },
  'nginx-test': {
    title: 'لماذا نختبر قبل إعادة تحميل nginx؟',
    body: [
      'يفحص الأمر nginx -t كل ملفات الإعداد دون أن يغيّر شيئاً. وتعني العبارتان «syntax is ok» و«test is successful» أن إعادة التحميل آمنة.',
      'اختبر دائماً قبل systemctl reload nginx. فإعادة التحميل بملف فيه خطأ تُرفض، وإعادة التشغيل (restart) قد توقف موقعك. '
      + 'والاختبار أولاً يُبقي موقعك يعمل بينما تُصلح الأخطاء.',
    ],
    try: 'sudo nginx -t',
  },
  permissions: {
    title: 'لماذا تظهر «Permission denied»؟',
    body: [
      'لكل ملف ومجلد مالكٌ ومجموعةٌ وصلاحيات: r (قراءة) وw (كتابة) وx (تنفيذ، أو دخول المجلد). '
      + 'يعرضها الأمر ls -l، ويعرض whoami من أنت الآن.',
      'إن كان الملف من ملفات النظام فنفّذ الأمر مع sudo. وإن كان يجب أن يكون لك أو لخدمة ما فغيّر مالكه '
      + 'بالأمر chown. وتجنّب chmod 777، فهو يسمح للجميع بتعديل الملف.',
    ],
    try: 'ls -l',
  },
  'chmod-numbers': {
    title: 'ماذا تعني الأرقام في chmod؟',
    body: [
      'كل رقم مجموع: r = 4 وw = 2 وx = 1. والأرقام الثلاثة هي للمالك، ثم للمجموعة، ثم لبقية المستخدمين.',
      '755 = rwxr-xr-x (للمجلدات والبرامج)، و644 = rw-r--r-- (للملفات العادية)، و600 = rw------- (للملفات الخاصة مثل مفاتيح SSH).',
    ],
    try: 'ls -l',
  },
  localhost: {
    title: 'ما هو localhost؟',
    body: [
      'يعني localhost (أو 127.0.0.1) «هذا الجهاز نفسه». فالأمر curl http://localhost يطلب الصفحة من خادم الويب على هذا الخادم، كما يفعل المتصفح.',
      'هكذا تتحقق من موقعك من داخل الخادم. ولا يوجد في هذا المختبر إنترنت حقيقي، لذلك فإن curl هو طريقتك لرؤية موقعك.',
    ],
    try: 'curl -I http://localhost',
  },
  'docker-ports': {
    title: 'ماذا يعني ‎-p 8080:80؟',
    body: [
      'للحاوية شبكتها الخاصة. والخيار ‎-p host:container ينشر منفذاً: ‎-p 8080:80 يوجّه المنفذ 8080 على الخادم إلى المنفذ 80 داخل الحاوية.',
      'من دون ‎-p يعمل التطبيق، لكن لا شيء خارج الحاوية يستطيع الوصول إليه. ويعرض docker ps المنافذ المنشورة.',
    ],
    try: 'docker ps',
  },
  case: {
    title: 'لحالة الأحرف أهميتها',
    body: [
      'يفرّق لينكس بين الأحرف الكبيرة والصغيرة: ls وLS أمران مختلفان، وFile.txt وfile.txt ملفان مختلفان. والأوامر تُكتب بأحرف صغيرة في الغالب.',
      'نصيحة: اكتب الأحرف الأولى ثم اضغط Tab، فتُكمل الطرفية الاسم عنك وتجنّبك أخطاء الكتابة.',
    ],
  },
  history: {
    title: 'مفتاحان يوفّران وقتك',
    body: [
      'يعيد السهم للأعلى (↑) أوامرك السابقة، فتستطيع تنفيذ أحدها مجدداً أو تصحيح خطأ فيه بدل كتابته كله.',
      'ويُكمل Tab أسماء الأوامر والملفات والمجلدات، واضغطه مرتين لترى كل الخيارات. ويسرد الأمر history الأوامر التي نفّذتها.',
    ],
    try: 'history',
  },
  placeholder: {
    title: 'الأقواس في الأمثلة تعني «ضع قيمتك هنا»',
    body: [
      'في الشروح والإجابات تدلّ ‎<...>‎ و‎[...]‎ على مكانٍ تضع فيه قيمتك أنت، وتُحذف الأقواس معها. '
      + 'فالأمر git clone <https://github.com/you/app.git> يُكتب هكذا: git clone https://github.com/you/app.git.',
      'وفي الطرفية ليست < و> للزينة: فهي تُدخل ملفاً إلى الأمر أو تُرسل مخرجاته إلى ملف، فيفشل الأمر أو يُنشئ ملفاً غريباً. '
      + 'أما الأقواس المربعة في نصوص المساعدة فتدلّ على جزء اختياري.',
    ],
  },
  'ssh-perms': {
    title: 'مفاتيح SSH تحتاج مالكاً وصلاحيات صارمة',
    body: [
      'يتحقق sshd ممّن يملك ‎~/.ssh‎ والملف authorized_keys ومن يستطيع الكتابة فيهما. فإن كان مالكهما مستخدماً آخر، أو كانت '
      + 'المجموعة أو بقية المستخدمين يستطيعون الكتابة فيهما، يتجاهل الخادم الحقيقي المفتاح (StrictModes) ويفشل الدخول.',
      'سلّم المجلد لمستخدمه وأغلقه، وهنا للمستخدم deploy (ضع اسم مستخدمك): chown -R deploy:deploy /home/deploy/.ssh، '
      + 'ثم chmod 700 /home/deploy/.ssh وchmod 600 /home/deploy/.ssh/authorized_keys. وإن بقي المجلد ملكاً لـ root فسيعمل الدخول، '
      + 'لكن المستخدم لن يستطيع إضافة مفاتيحه أو تغييرها.',
    ],
    try: 'ls -la ~/.ssh',
  },
};

/** Library order: roughly the order a student meets them. */
export const CARD_IDS: CardId[] = [
  'prompt', 'password', 'sudo-cache', 'silence', 'history', 'case', 'ctrl-c', 'nano', 'vim',
  'permissions', 'chmod-numbers', 'placeholder', 'ssh-perms', 'nginx-test', 'localhost', 'docker-ports',
];

const TEXT: Record<Lang, Record<CardId, CardText>> = { en: EN, ar: AR };

export function card(lang: Lang, id: CardId): Card {
  const t = TEXT[lang][id];
  return { id, title: t.title, body: [...t.body], try: t.try };
}

export const CARD_UI: Record<Lang, { library: string; libraryLead: string; gotIt: string; all: string; close: string; tryIt: string; copied: string; label: string; isNew: string; move: string; read: string }> = {
  en: {
    library: 'Learning cards',
    libraryLead: 'Short explanations of things in the terminal that surprise almost everyone at first. '
      + 'Each card also appears by itself the first time you meet the situation.',
    gotIt: 'Got it', all: 'All cards', close: 'Close', tryIt: 'Try:', copied: 'Copied', label: 'Learning card', isNew: 'not seen yet',
    move: 'Move the card: drag it, or use the arrow keys. Double-click (or Home) puts it back in the corner.',
    read: 'Read',
  },
  ar: {
    library: 'بطاقات التعلّم',
    libraryLead: 'شروح قصيرة لأشياء في الطرفية تفاجئ الجميع تقريباً في البداية. '
      + 'وتظهر كل بطاقة وحدها أول مرة تمرّ فيها بالموقف.',
    gotIt: 'حسناً، فهمت', all: 'كل البطاقات', close: 'إغلاق', tryIt: 'جرّب:', copied: 'تم النسخ', label: 'بطاقة تعلّم', isNew: 'لم تظهر بعد',
    move: 'حرّك البطاقة: اسحبها، أو استعمل الأسهم. ونقرتين (أو Home) بترجّعها لمكانها بالزاوية.',
    read: 'اقرأ',
  },
};

// ---- Triggers ----

/** The simple commands of a line, split at && || ; | (quotes respected), each as words. */
export function simpleCommands(line: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let w = '';
  let q: string | null = null;
  const endWord = () => { if (w) { words.push(w); w = ''; } };
  const endCmd = () => { endWord(); if (words.length) out.push(words); words = []; };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q) q = null; else w += c; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === ' ' || c === '\t') { endWord(); continue; }
    if (c === ';' || c === '|' || c === '&') { endCmd(); if (line[i + 1] === c) i++; continue; }
    w += c;
  }
  endCmd();
  return out;
}

/** Words of a command after a leading sudo (with its flags) and env assignments. */
function core(words: string[]): string[] {
  let i = 0;
  while (i < words.length && /^\w+=/.test(words[i])) i++;
  if (words[i] === 'sudo') { i++; while (i < words.length && words[i].startsWith('-')) i++; }
  return words.slice(i);
}

const FOLLOW = /^-\w*f\w*$|^--follow$/;
function runsUntilStopped(w: string[]): boolean {
  const [cmd, ...args] = w;
  if (cmd === 'ping') return !args.some((a) => /^-\w*c/.test(a));
  if (cmd === 'tail' || cmd === 'journalctl') return args.some((a) => FOLLOW.test(a));
  if (cmd === 'docker' && args[0] === 'logs') return args.some((a) => FOLLOW.test(a));
  if (cmd === 'docker' && args[0] === 'compose' && args[1] === 'logs') return args.some((a) => FOLLOW.test(a));
  if (cmd === 'pm2' && args[0] === 'logs') return !args.includes('--nostream');
  return false;
}

/** A word with a copied placeholder: <anything> (not <<), or [..] around a URL, `your…`, `...` or an UPPER_CASE name. */
const ANGLE = /<[^<>\s]{2,}>/;
const SQUARE = /\[(?:[^[\]\s]*(?::\/\/|your|\.\.\.)[^[\]\s]*|[A-Z][A-Z0-9_-]+)\]/;
const isPlaceholder = (w: string): boolean => !w.startsWith('<<') && (ANGLE.test(w) || SQUARE.test(w));

/** Cards to show as a command starts (before it runs). */
export function cardsBefore(line: string): CardId[] {
  const ids: CardId[] = [];
  if (simpleCommands(line).some((w) => w.some(isPlaceholder))) ids.push('placeholder');
  for (const raw of simpleCommands(line)) {
    const w = core(raw);
    const [cmd, ...args] = w;
    if (!cmd) continue;
    if (runsUntilStopped(w)) ids.push('ctrl-c');
    if (cmd === 'vim' || cmd === 'vi') ids.push('vim');
    if (cmd === 'nano') ids.push('nano');
    if (cmd === 'chmod' && args.some((a) => /^[0-7]{3,4}$/.test(a))) ids.push('chmod-numbers');
    if ((cmd === 'curl' || cmd === 'wget') && args.some((a) => /(^|\/\/)(localhost|127\.0\.0\.1)([:/]|$)/.test(a))) ids.push('localhost');
    if (cmd === 'docker' && args[0] === 'run' && args.some((a) => a === '-p' || a.startsWith('-p') || a.startsWith('--publish'))) ids.push('docker-ports');
  }
  return [...new Set(ids)];
}

const QUIET = new Set(['cd', 'mkdir', 'touch', 'cp', 'mv', 'rm', 'rmdir', 'chmod', 'chown', 'chgrp', 'ln', 'export', 'usermod']);
const QUIET_SYSTEMCTL = new Set(['start', 'stop', 'restart', 'reload', 'daemon-reload']);

export interface AfterInfo {
  line: string;
  exit: number;
  output: string;
  /** A password prompt appeared while this command ran. */
  askedSecret: boolean;
  /** sudo asked for a password at some earlier point in this page session. */
  sudoAskedBefore: boolean;
  /** How many commands this page session has run, this one included. */
  count: number;
  /** A normal user's ~/.ssh or authorized_keys has a loose owner or mode (see looseSshKeys). */
  sshLoose?: boolean;
}

/** Cards to show after a command finished. */
export function cardsAfter(a: AfterInfo): CardId[] {
  const ids: CardId[] = [];
  const cmds = simpleCommands(a.line);
  const cores = cmds.map(core);
  const out = a.output;
  if (/Permission denied/.test(out) && !/Permission denied \(publickey/.test(out)) ids.push('permissions');
  const nf = /(?:^|[\s:])([^\s:]+): command not found/m.exec(out);
  if (nf && /[A-Z]/.test(nf[1])) ids.push('case');
  if (cores.some((w) => w[0] === 'nginx' && w.includes('-t'))) ids.push('nginx-test');
  if (a.exit === 0 && !a.askedSecret && a.sudoAskedBefore && cmds.some((w) => w[0] === 'sudo' && !w.includes('-k') && !w.includes('-K'))) {
    ids.push('sudo-cache');
  }
  if (a.exit === 0 && out.trim() === '' && cores.length > 0 && cores.every((w) => QUIET.has(w[0])
    || (w[0] === 'systemctl' && QUIET_SYSTEMCTL.has(w[1] ?? '')))) ids.push('silence');
  if (a.count >= 10) ids.push('history');
  // only once the student has moved on from the .ssh commands (mid-setup the folder is still root's)
  if (a.sshLoose && !/\.ssh|authorized_keys|ssh-keygen|ssh-copy-id/.test(a.line)) ids.push('ssh-perms');
  return ids;
}

// ---- Seen store ----

export const SEEN_KEY = 'lab-cards-seen';
export interface KV { getItem(k: string): string | null; setItem(k: string, v: string): void }

/** Which cards this browser has already shown. Storage failures (private mode) fall back to memory. */
export class SeenCards {
  private seen = new Set<CardId>();
  constructor(private readonly store: KV | null) {
    try {
      const raw = store?.getItem(SEEN_KEY);
      const arr: unknown = raw ? JSON.parse(raw) : [];
      if (Array.isArray(arr)) for (const id of arr) if ((CARD_IDS as string[]).includes(id)) this.seen.add(id as CardId);
    } catch { /* unreadable: start empty */ }
  }
  has(id: CardId): boolean { return this.seen.has(id); }
  get size(): number { return this.seen.size; }
  add(id: CardId): void {
    if (this.seen.has(id)) return;
    this.seen.add(id);
    try { this.store?.setItem(SEEN_KEY, JSON.stringify([...this.seen])); } catch { /* memory only */ }
  }
}

/**
 * Decides which card the toast shows next: one at a time, each card once. The newest moment wins: cards that just
 * fired go first, and a card still on screen goes back right after them (so it is not lost).
 */
export class CardQueue {
  private q: CardId[] = [];
  constructor(private readonly seen: SeenCards) {}
  /** Adds the unseen ones of `ids` to the front; `showing` (on screen now) goes after them. True when any was added. */
  push(ids: CardId[], showing: CardId | null = null): boolean {
    const fresh = [...new Set(ids)].filter((id) => !this.seen.has(id) && id !== showing);
    if (!fresh.length) return false;
    this.q = this.q.filter((id) => !fresh.includes(id) && id !== showing);
    this.q.unshift(...fresh, ...(showing ? [showing] : []));
    return true;
  }
  /** The next card to show, marked as seen (so a reload does not show it again). */
  next(): CardId | null {
    const id = this.q.shift() ?? null;
    if (id) this.seen.add(id);
    return id;
  }
  get pending(): number { return this.q.length; }
}
