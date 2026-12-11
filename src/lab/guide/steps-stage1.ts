// Stage 1: set up and secure a new server. Every check reads the machine state, so any valid command path passes.
import type { Machine } from '../core/machine';
import { listUsers, groupsOf, type PasswdEntry } from '../core/users';
import { canSudo } from '../core/sudoers';
import { effectiveSshd, loadedSshd, sshPort, sshListening, isLockedOut } from '../sim/sshd';
import { portAllowed } from '../sim/ufw-rules';
import type { Step } from './progress';

const ROOT = { uid: 0, gid: 0, groups: [0] };

/** Ordinary users: uid >= 1000 (not `nobody`) whose home directory exists. */
export function humans(m: Machine): PasswdEntry[] {
  return listUsers(m.fs).filter((u) => u.uid >= 1000 && u.uid < 65534 && isDir(m, u.home));
}
function isDir(m: Machine, p: string): boolean {
  try { return m.fs.stat(p, ROOT).kind === 'dir'; } catch { return false; }
}
function sudoers(m: Machine): PasswdEntry[] {
  return humans(m).filter((u) => groupsOf(m.fs, u.name).includes('sudo') || canSudo(m.fs, u.name));
}
/**
 * The user the hints should name: the student may call it anything, `deploy` is only the example. A sudo user
 * named deploy, else the first sudo user, else deploy or the first normal user; null before any exists.
 */
export function labUser(m: Machine): string | null {
  const pick = (us: PasswdEntry[]) => (us.find((u) => u.name === 'deploy') ?? us[0])?.name ?? null;
  return pick(sudoers(m)) ?? pick(humans(m));
}
/** `text` with the example name `deploy` replaced by the student's user (unchanged while there is none). */
export function forUser(text: string, user: string | null): string {
  return user && user !== 'deploy' ? text.replace(/\bdeploy\b/g, user) : text;
}

/** A line of authorized_keys that starts with a key type. */
const KEY_LINE = /^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-\S+|sk-\S+)\s+\S+/m;
function hasKey(m: Machine, u: PasswdEntry): boolean {
  try {
    if (KEY_LINE.test(m.fs.readFile(`${u.home}/.ssh/authorized_keys`, ROOT))) return true;
  } catch { /* none */ }
  try {
    return m.fs.readdir(`${u.home}/.ssh`, ROOT).some((f) => /^id_.*\.pub$/.test(f));
  } catch { return false; }
}
/** Would the firewall let port 80 in if ufw were on? (A rule for 80, 80/tcp, Nginx HTTP or Nginx Full.) */
function ruleAllows(m: Machine, port: number): boolean {
  const probe = Object.assign(Object.create(m) as Machine, { s: { ...m.s, ufw: { ...m.s.ufw, enabled: true } } });
  return portAllowed(probe, port);
}
/** authorized_keys files with a key line under /home that belong to no sudo user (a key copied to the example's home). */
function strayKeys(m: Machine): string[] {
  const own = new Set(sudoers(m).map((u) => `${u.home}/.ssh/authorized_keys`));
  let dirs: string[] = [];
  try { dirs = m.fs.readdir('/home', ROOT); } catch { return []; }
  return dirs.map((d) => `/home/${d}/.ssh/authorized_keys`).filter((p) => {
    if (own.has(p)) return false;
    try { return KEY_LINE.test(m.fs.readFile(p, ROOT)); } catch { return false; }
  });
}
const ufwWarn = (m: Machine) => m.s.ufw.enabled;
const lockedWhileActive = (m: Machine) => m.s.ufw.enabled && sshListening(m) && isLockedOut(m);

export const LOCKOUT_REASON = {
  en: "The firewall is on but the SSH port is not allowed. If you leave now you won't be able to log in again.",
  ar: 'الجدار الناري مفعّل لكن منفذ SSH غير مسموح — إذا خرجت الآن فلن تستطيع الدخول مجدداً',
};
export { lockedWhileActive };

export const STAGE1: Step[] = [
  {
    id: 's1.update', stage: 1,
    title: { en: 'Update the package list', ar: 'حدّث قائمة الحزم' },
    body: {
      en: 'A new server has an old list of packages. Refresh it before you install anything.',
      ar: 'قائمة الحزم على الخادم الجديد قديمة. حدّثها قبل تثبيت أي شيء.',
    },
    hints: ['apt update'],
    what: {
      en: "`apt update` downloads the latest list of available packages and their versions from Ubuntu's servers. It only refreshes the list: nothing is installed and nothing on the server changes yet.",
      ar: 'يُنزّل الأمر `apt update` من خوادم Ubuntu أحدث قائمة بالحزم المتاحة وإصداراتها. هو يحدّث القائمة فقط، فلا يثبّت شيئاً ولا يغيّر شيئاً على الخادم بعد.',
    },
    why: {
      en: 'The list on a new server is out of date, so apt could install old versions or not find a package at all. Refreshing it first means every install and upgrade after it uses the newest versions and their security fixes.',
      ar: 'قائمة الخادم الجديد قديمة، فقد يثبّت `apt` إصدارات قديمة أو لا يجد الحزمة أصلاً. وحين تحدّثها أولاً يعتمد كل تثبيت وتحديث بعدها على أحدث الإصدارات وإصلاحاتها الأمنية.',
    },
    hintNotes: {
      'apt update': { en: "Downloads the latest list of packages and versions from Ubuntu's servers; it does not install anything.", ar: 'يُنزّل أحدث قائمة بالحزم وإصداراتها من خوادم Ubuntu، ولا يثبّت شيئاً.' },
    },
    check: (m) => m.s.aptUpdatedAt !== null
      ? { pass: true }
      : { pass: false, reason: { en: 'The package list has not been refreshed yet.', ar: 'لم تُحدَّث قائمة الحزم بعد.' } },
  },
  {
    id: 's1.upgrade', stage: 1,
    title: { en: 'Upgrade installed packages', ar: 'حدّث الحزم المثبتة' },
    body: {
      en: 'Install the security fixes and new versions that update found.',
      ar: 'ثبّت التحديثات الأمنية والإصدارات الجديدة التي وجدها `apt update`.',
    },
    hints: ['apt upgrade -y'],
    what: {
      en: '`apt upgrade` downloads and installs the newer versions that `apt update` found for the packages already on the server. Many of these updates are security fixes.',
      ar: 'يُنزّل الأمر `apt upgrade` الإصدارات الأحدث التي وجدها `apt update` للحزم المثبتة على الخادم، ويثبّتها مكان القديمة. وكثير من هذه التحديثات إصلاحات أمنية.',
    },
    why: {
      en: 'The system image of a new server is often weeks or months old, and old packages can have known security holes that attackers look for. Upgrading closes those holes before the server goes to work.',
      ar: 'كثيراً ما تكون صورة النظام على الخادم الجديد قديمة بأسابيع أو أشهر، وقد تحتوي الحزم القديمة على ثغرات أمنية معروفة يبحث عنها المهاجمون. والتحديث يسدّ هذه الثغرات قبل أن يبدأ الخادم عمله.',
    },
    hintNotes: {
      'apt upgrade -y': { en: 'Installs every available update for the installed packages; -y answers "yes" to the confirmation question.', ar: 'يثبّت كل التحديثات المتاحة للحزم المثبتة، والخيار -y يجيب بـ«نعم» عن سؤال التأكيد.' },
    },
    check: (m) => m.s.upgraded
      ? { pass: true }
      : { pass: false, reason: { en: 'Packages have not been upgraded yet.', ar: 'لم تُحدَّث الحزم المثبتة بعد.' } },
  },
  {
    id: 's1.user', stage: 1,
    title: { en: 'Create a normal user', ar: 'أنشئ مستخدماً عادياً' },
    body: {
      en: 'Working as root all the time is risky. Create a user with its own home directory. The examples call it `deploy`; any name works, and the next steps will use yours.',
      ar: 'العمل بحساب root طوال الوقت خطر. أنشئ مستخدماً له مجلد منزل خاص به. تسمّيه الأمثلة `deploy`، ويصلح أي اسم، وستستخدم الخطوات التالية الاسم الذي تختاره.',
    },
    hints: ['adduser deploy', 'useradd -m -s /bin/bash deploy'],
    what: {
      en: 'Creates a new everyday account, here called `deploy`, with its own home folder `/home/deploy`. `adduser` also asks you to choose a password for it.',
      ar: 'ينشئ حساباً جديداً للعمل اليومي، اسمه هنا `deploy`، وله مجلد منزل خاص به هو `/home/deploy`. ويطلب منك `adduser` أيضاً اختيار كلمة مرور له.',
    },
    why: {
      en: 'root can do anything without asking, so one typo as root can break the whole system. Attackers also try the name root first, because it exists on every Linux server.',
      ar: 'يستطيع root فعل أي شيء دون أن يسأل، لذا قد يكفي خطأ إملائي واحد بحسابه لتعطيل النظام كله. كما أن المهاجمين يجرّبون اسم root أولاً لأنه موجود على كل خادم لينكس.',
    },
    hintNotes: {
      'adduser deploy': { en: 'Creates the user deploy with a home folder and asks for a password (the friendly Ubuntu tool).', ar: 'ينشئ المستخدم deploy مع مجلد منزله ويطلب كلمة مرور له (الأداة الميسّرة في Ubuntu).' },
      'useradd -m -s /bin/bash deploy': { en: 'The low-level way: -m creates the home folder and -s sets bash as the shell; no password is set.', ar: 'الطريقة الأساسية: الخيار -m ينشئ مجلد المنزل و -s يجعل bash هو الصدفة، ولا يضبط كلمة مرور.' },
    },
    check: (m) => {
      if (humans(m).length > 0) return { pass: true };
      const homeless = listUsers(m.fs).find((u) => u.uid >= 1000 && u.uid < 65534);
      if (homeless) {
        return { pass: false, reason: {
          en: `The user \`${homeless.name}\` exists but has no home folder \`${homeless.home}\` (\`useradd\` without \`-m\` does not create it). Create it, or make the user again with \`adduser\` or \`useradd -m\`.`,
          ar: `المستخدم \`${homeless.name}\` موجود لكن ليس له مجلد منزل \`${homeless.home}\` (الأمر \`useradd\` دون \`-m\` لا ينشئه). أنشئ المجلد، أو أنشئ المستخدم من جديد بـ \`adduser\` أو \`useradd -m\`.`,
        } };
      }
      return { pass: false, reason: { en: 'No normal user with an existing home directory yet.', ar: 'لا يوجد مستخدم عادي له مجلد منزل بعد.' } };
    },
  },
  {
    id: 's1.sudo', stage: 1,
    title: { en: 'Give the user sudo rights', ar: 'امنح المستخدم صلاحية sudo' },
    body: {
      en: 'Add the user to the `sudo` group so it can run admin commands when needed.',
      ar: 'أضف المستخدم إلى مجموعة `sudo` ليتمكن من تنفيذ أوامر الإدارة عند الحاجة.',
    },
    hints: ['usermod -aG sudo deploy', 'groups deploy'],
    what: {
      en: 'Adds the user to the `sudo` group. Members of this group can run a single command as root by putting `sudo` in front of it and typing their own password.',
      ar: 'يضيف المستخدم إلى مجموعة `sudo`. ويستطيع أعضاء هذه المجموعة تنفيذ أمر واحد بصلاحيات root بكتابة `sudo` قبله وإدخال كلمة مرورهم.',
    },
    why: {
      en: 'You still need admin power to install packages and change settings, but only for a moment and only when you ask for it. On a real server sudo also logs who ran which admin command, which helps when something goes wrong.',
      ar: 'ستظل تحتاج صلاحيات الإدارة لتثبيت الحزم وتغيير الإعدادات، لكن للحظة فقط وحين تطلبها بنفسك. وعلى الخادم الحقيقي يسجّل sudo أيضاً من نفّذ كل أمر إداري، وهذا يساعد حين يحدث خلل.',
    },
    hintNotes: {
      'usermod -aG sudo deploy': { en: 'Adds deploy to the sudo group; -a appends, so deploy keeps its other groups.', ar: 'يضيف deploy إلى مجموعة sudo، والخيار -a يعني الإضافة فيحتفظ deploy بمجموعاته الأخرى.' },
      'groups deploy': { en: 'Lists the groups deploy belongs to, so you can check that sudo is there.', ar: 'يعرض المجموعات التي ينتمي إليها deploy لتتأكد أن sudo بينها.' },
    },
    check: (m) => sudoers(m).length > 0
      ? { pass: true }
      : { pass: false, reason: { en: 'No normal user can use sudo yet.', ar: 'لا يوجد مستخدم عادي يستطيع استخدام sudo بعد.' } },
  },
  {
    id: 's1.login', stage: 1,
    title: { en: 'Log in as that user', ar: 'ادخل بحساب هذا المستخدم' },
    body: {
      en: 'Switch to the new user and run a command as them. From now on, work as this user and use sudo.',
      ar: 'انتقل إلى المستخدم الجديد ونفّذ أمراً بحسابه. من الآن اعمل بهذا الحساب واستخدم sudo.',
    },
    hints: ['su - deploy', 'sudo -iu deploy', 'whoami'],
    what: {
      en: 'Switches your session to the new user, so the commands you type now run as that user. The prompt ends with `$` instead of `#`, and `whoami` prints the new name.',
      ar: 'ينقل جلستك إلى المستخدم الجديد، فتُنفَّذ الأوامر التي تكتبها بحسابه. ينتهي سطر الأوامر عندها بـ `$` بدلاً من `#`، ويعرض `whoami` الاسم الجديد.',
    },
    why: {
      en: 'From now on you work as a normal user and use `sudo` only when a task needs root. Trying the account now also shows that it really works before you depend on it.',
      ar: 'من الآن تعمل بحساب عادي، ولا تستخدم `sudo` إلا حين تحتاج المهمة صلاحيات root. وتجربة الحساب الآن تؤكد أنه يعمل فعلاً قبل أن تعتمد عليه.',
    },
    hintNotes: {
      'su - deploy': { en: 'Starts a login shell as deploy (no password is asked when you are root); exit brings you back.', ar: 'يفتح جلسة دخول بحساب deploy (لا تُطلب كلمة مرور حين تكون root)، ويعيدك exit إلى حسابك السابق.' },
      'sudo -iu deploy': { en: "Opens a login shell as deploy through sudo, so it needs your own password, not deploy's.", ar: 'يفتح جلسة دخول بحساب deploy عبر sudo، فيطلب كلمة مرورك أنت لا كلمة مرور deploy.' },
      'whoami': { en: 'Prints the name of the user you are working as right now.', ar: 'يعرض اسم المستخدم الذي تعمل به الآن.' },
    },
    check: (m) => {
      const names = new Set(sudoers(m).map((u) => u.name));
      return m.s.events.some((e) => e.t === 'cmd' && names.has(e.user))
        ? { pass: true }
        : { pass: false, reason: { en: 'No command has run as the new user yet.', ar: 'لم يُنفَّذ أي أمر بحساب المستخدم الجديد بعد.' } };
    },
  },
  {
    id: 's1.sshkey', stage: 1,
    title: { en: 'Set up an SSH key', ar: 'جهّز مفتاح SSH' },
    body: {
      en: 'On a real server you create the key on your laptop and copy it over. In this lab root plays your laptop: run `ssh-keygen` as root, then append the root `.pub` file to `/home/deploy/.ssh/authorized_keys` and give the folder to `deploy` with the right permissions. `ssh-copy-id deploy@localhost` does the same, but it needs password login (off by default on Ubuntu 24.04 cloud images) and the password of `deploy`.',
      ar: 'على خادم حقيقي تنشئ المفتاح على حاسوبك ثم تنسخه. في هذا المختبر يمثّل root حاسوبك: نفّذ `ssh-keygen` بحساب root، ثم أضف ملف `.pub` الخاص بـ root إلى `/home/deploy/.ssh/authorized_keys` وسلّم المجلد للمستخدم `deploy` بالصلاحيات الصحيحة. الأمر `ssh-copy-id deploy@localhost` يفعل الشيء نفسه، لكنه يحتاج دخولاً بكلمة المرور (معطّل افتراضياً في صور Ubuntu 24.04 السحابية) وكلمة مرور `deploy`.',
    },
    hints: ['ssh-keygen -t ed25519', 'mkdir -p /home/deploy/.ssh', 'cat ~/.ssh/id_ed25519.pub >> /home/deploy/.ssh/authorized_keys', 'chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys', 'ssh-copy-id deploy@localhost'],
    what: {
      en: "Creates a key pair: a private key that stays with you and a public key (`.pub`) that goes into the user's `~/.ssh/authorized_keys`. The server then lets in whoever proves they hold the matching private key, without a password.",
      ar: 'ينشئ زوجاً من المفاتيح: مفتاحاً خاصاً يبقى معك، ومفتاحاً عاماً (`.pub`) يوضع في الملف `~/.ssh/authorized_keys` لدى المستخدم. بعدها يسمح الخادم بالدخول لمن يُثبت أنه يملك المفتاح الخاص المطابق، دون كلمة مرور.',
    },
    why: {
      en: 'A key is practically impossible to guess, while bots try common passwords on every public server all day long. With a working key you can safely turn off root login in the next step.',
      ar: 'يكاد يستحيل تخمين المفتاح، بينما تجرّب البرامج الآلية كلمات المرور الشائعة على كل خادم عام طوال اليوم. وحين يعمل مفتاحك تستطيع أن تعطّل دخول root بأمان في الخطوة التالية.',
    },
    hintNotes: {
      'ssh-keygen -t ed25519': { en: 'Creates a key pair of the modern ed25519 type: ~/.ssh/id_ed25519 (private) and id_ed25519.pub (public).', ar: 'ينشئ زوج مفاتيح من النوع الحديث ed25519: الملف ~/.ssh/id_ed25519 (الخاص) والملف id_ed25519.pub (العام).' },
      'mkdir -p /home/deploy/.ssh': { en: "Creates the .ssh folder in deploy's home; -p does not complain if it already exists.", ar: 'ينشئ المجلد .ssh في منزل deploy، والخيار -p يمنع الخطأ إن كان موجوداً.' },
      'cat ~/.ssh/id_ed25519.pub >> /home/deploy/.ssh/authorized_keys': { en: 'Adds your public key to the keys allowed to log in as deploy; >> appends without erasing.', ar: 'يضيف مفتاحك العام إلى المفاتيح المسموح لها بالدخول بحساب deploy، والرمز >> يضيف دون أن يمسح ما قبله.' },
      'chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys': { en: 'Gives the folder to deploy and closes it to everyone else, as sshd expects for key files.', ar: 'يجعل deploy مالك المجلد ويغلقه أمام الآخرين، كما يتوقع sshd لملفات المفاتيح.' },
      'ssh-copy-id deploy@localhost': { en: "Copies your public key into deploy's authorized_keys in one go; it needs password login to be allowed.", ar: 'ينسخ مفتاحك العام إلى authorized_keys لدى deploy في خطوة واحدة، لكنه يحتاج أن يكون الدخول بكلمة المرور مسموحاً.' },
    },
    check: (m) => {
      if (sudoers(m).some((u) => hasKey(m, u))) return { pass: true };
      const stray = strayKeys(m)[0];
      const user = sudoers(m)[0];
      if (stray && user) {
        const want = `${user.home}/.ssh/authorized_keys`;
        return { pass: false, reason: {
          en: `There is a key in \`${stray}\`, but your sudo user is \`${user.name}\`: its key belongs in \`${want}\`.`,
          ar: `يوجد مفتاح في \`${stray}\`، لكن مستخدمك صاحب صلاحية sudo هو \`${user.name}\`، ومكان مفتاحه هو \`${want}\`.`,
        } };
      }
      return { pass: false, reason: { en: 'The user has no key yet (no key line in `authorized_keys` and no `id_*.pub`).', ar: 'ليس للمستخدم مفتاح بعد (لا سطر مفتاح في `authorized_keys` ولا `id_*.pub`).' } };
    },
  },
  {
    id: 's1.sshroot', stage: 1,
    title: { en: 'Disable root login over SSH', ar: 'عطّل دخول root عبر SSH' },
    body: {
      en: 'First make sure you can log in as the new user with a key (`ssh deploy@localhost`). Then set `PermitRootLogin no` in `/etc/ssh/sshd_config`, check it with `sshd -t`, and restart ssh so it takes effect.',
      ar: 'تأكد أولاً أنك تستطيع الدخول بالمستخدم الجديد بالمفتاح (`ssh deploy@localhost`). ثم اكتب `PermitRootLogin no` في `/etc/ssh/sshd_config`، وافحصه بـ `sshd -t`، وأعد تشغيل ssh ليبدأ العمل بالإعداد الجديد.',
    },
    hints: ['ssh deploy@localhost', 'sudo nano /etc/ssh/sshd_config', 'sudo sshd -t', 'sudo systemctl restart ssh'],
    what: {
      en: 'Sets `PermitRootLogin no` in `/etc/ssh/sshd_config`, so the SSH server refuses anyone who tries to log in as root. The change only takes effect after you restart the `ssh` service.',
      ar: 'يضبط `PermitRootLogin no` في الملف `/etc/ssh/sshd_config`، فيرفض خادم SSH كل من يحاول الدخول بحساب root. ولا يبدأ العمل بهذا التغيير إلا بعد إعادة تشغيل خدمة `ssh`.',
    },
    why: {
      en: 'root exists on every Linux server, so bots try to log in as root first. With root login off, an attacker has to know a user name and hold its key, while you still get admin power through `sudo`.',
      ar: 'الحساب root موجود على كل خادم لينكس، لذا تحاول البرامج الآلية الدخول به أولاً. وحين تعطّل دخوله يحتاج المهاجم إلى معرفة اسم مستخدم وامتلاك مفتاحه، بينما تبقى صلاحيات الإدارة متاحة لك عبر `sudo`.',
    },
    hintNotes: {
      'ssh deploy@localhost': { en: 'Logs in over SSH as deploy, to prove your key works before you close the door to root.', ar: 'يدخل عبر SSH بحساب deploy، لتتأكد أن مفتاحك يعمل قبل أن تغلق الباب أمام root.' },
      'sudo nano /etc/ssh/sshd_config': { en: "Opens the SSH server's settings file in the nano editor, with root rights.", ar: 'يفتح ملف إعدادات خادم SSH في المحرر nano بصلاحيات root.' },
      'sudo sshd -t': { en: 'Checks the SSH settings for mistakes; no output means the file is fine.', ar: 'يفحص إعدادات SSH بحثاً عن الأخطاء، وعدم ظهور أي مخرجات يعني أن الملف سليم.' },
      'sudo systemctl restart ssh': { en: 'Restarts the SSH service (called ssh on Ubuntu) so it reads the new settings.', ar: 'يعيد تشغيل خدمة SSH (اسمها ssh في Ubuntu) لتقرأ الإعدادات الجديدة.' },
    },
    check: (m) => {
      if (loadedSshd(m).permitRootLogin === 'no') return { pass: true };
      if (effectiveSshd(m.fs).permitRootLogin === 'no') {
        return { pass: false, reason: { en: 'You edited the file but did not restart ssh.', ar: 'عدّلت الملف لكن لم تُعِد تشغيل ssh' } };
      }
      return { pass: false, reason: { en: 'Root login is still allowed by the running ssh.', ar: 'ما زال ssh العامل يسمح بدخول root.' } };
    },
    sticky: (m) => loadedSshd(m).permitRootLogin === 'no',
  },
  {
    id: 's1.ufw', stage: 1,
    title: { en: 'Turn on the firewall (allow SSH first)', ar: 'فعّل الجدار الناري (اسمح بـ SSH أولاً)' },
    body: {
      en: 'Allow SSH, then enable ufw. Do it in this order, or you will lock yourself out.',
      ar: 'اسمح بـ SSH أولاً ثم فعّل ufw. التزم بهذا الترتيب وإلا أغلقت الباب على نفسك.',
    },
    hints: ['sudo ufw allow OpenSSH', 'sudo ufw enable', 'sudo ufw status'],
    what: {
      en: "Turns on ufw, Ubuntu's simple firewall, which blocks incoming connections unless a rule allows them. The `OpenSSH` rule keeps the SSH port (22) open so you can still log in.",
      ar: 'يفعّل ufw، وهو الجدار الناري الميسّر في Ubuntu، فيحجب الاتصالات الواردة ما لم تسمح بها قاعدة. وقاعدة `OpenSSH` تُبقي منفذ SSH (رقم 22) مفتوحاً لتستطيع الدخول.',
    },
    why: {
      en: 'Bots scan public servers within minutes, and every open port is a door they can test. A firewall leaves open only the doors you chose, and allowing SSH first keeps you from locking yourself out.',
      ar: 'تفحص البرامج الآلية الخوادم العامة خلال دقائق من تشغيلها، وكل منفذ مفتوح باب يمكنها تجربته. والجدار الناري لا يترك مفتوحاً إلا الأبواب التي اخترتها، والسماح بـ SSH أولاً يحميك من إغلاق الباب على نفسك.',
    },
    hintNotes: {
      'sudo ufw allow OpenSSH': { en: 'Adds a rule that lets SSH connections in (the OpenSSH profile means port 22/tcp).', ar: 'يضيف قاعدة تسمح باتصالات SSH الواردة (الملف التعريفي OpenSSH يعني المنفذ 22/tcp).' },
      'sudo ufw enable': { en: 'Turns the firewall on now and at every boot.', ar: 'يفعّل الجدار الناري الآن وعند كل إقلاع.' },
      'sudo ufw status': { en: 'Shows whether the firewall is active and which rules it has.', ar: 'يعرض هل الجدار الناري مفعّل وما القواعد التي فيه.' },
    },
    check: (m) => {
      if (lockedWhileActive(m)) return { pass: false, reason: LOCKOUT_REASON };
      if (!m.s.ufw.enabled) return { pass: false, reason: { en: 'The firewall is not active yet.', ar: 'الجدار الناري غير مفعّل بعد.' } };
      return portAllowed(m, sshPort(m)) ? { pass: true } : { pass: false, reason: { en: 'The SSH port is not allowed.', ar: 'منفذ SSH غير مسموح.' } };
    },
    sticky: ufwWarn,
  },
  {
    id: 's1.nginx', stage: 1,
    title: { en: 'Install nginx and open port 80', ar: 'ثبّت nginx وافتح المنفذ 80' },
    body: {
      en: 'Install the web server, then allow web traffic through the firewall.',
      ar: 'ثبّت خادم الويب ثم اسمح بحركة الويب في الجدار الناري.',
    },
    hints: ['sudo apt install nginx', "sudo ufw allow 'Nginx Full'", 'sudo ufw allow 80/tcp'],
    what: {
      en: 'Installs nginx, a web server that answers browsers on port 80, and adds a firewall rule that lets web traffic in. On Ubuntu, nginx starts by itself right after it is installed.',
      ar: 'يثبّت nginx، وهو خادم ويب يجيب المتصفحات على المنفذ 80، ويضيف قاعدة في الجدار الناري تسمح بحركة الويب. وفي Ubuntu يبدأ nginx العمل تلقائياً بعد تثبيته مباشرة.',
    },
    why: {
      en: 'Without a web server nothing answers when someone visits your server, and without the rule ufw blocks visitors before they reach nginx.',
      ar: 'من دون خادم ويب لن يجيب شيء حين يزور أحد خادمك، ومن دون القاعدة يحجب ufw الزوار قبل أن يصلوا إلى nginx.',
    },
    hintNotes: {
      'sudo apt install nginx': { en: 'Downloads and installs nginx with everything it needs.', ar: 'يُنزّل nginx ويثبّته مع كل ما يحتاج إليه.' },
      "sudo ufw allow 'Nginx Full'": { en: "Opens ports 80 (HTTP) and 443 (HTTPS) with nginx's firewall profile.", ar: 'يفتح المنفذين 80 (HTTP) و 443 (HTTPS) عبر الملف التعريفي الخاص بـ nginx.' },
      'sudo ufw allow 80/tcp': { en: 'Opens only port 80 over TCP, the port of plain HTTP.', ar: 'يفتح المنفذ 80 فقط عبر TCP، وهو منفذ HTTP العادي.' },
    },
    check: (m) => {
      if (!m.s.packages.nginx) return { pass: false, reason: { en: 'nginx is not installed yet.', ar: 'لم يُثبَّت nginx بعد.' } };
      return ruleAllows(m, 80)
        ? { pass: true }
        : { pass: false, reason: { en: 'No firewall rule allows port 80 yet.', ar: 'لا توجد قاعدة في الجدار الناري تسمح بالمنفذ 80 بعد.' } };
    },
  },
  {
    id: 's1.nginxrun', stage: 1,
    title: { en: 'Make sure nginx runs and starts on boot', ar: 'تأكد أن nginx يعمل ويبدأ مع الإقلاع' },
    body: {
      en: 'The service must be active now and enabled for the next reboot.',
      ar: 'يجب أن تكون الخدمة تعمل الآن ومفعّلة للإقلاع القادم.',
    },
    hints: ['systemctl status nginx', 'sudo systemctl enable --now nginx'],
    what: {
      en: 'Checks that the nginx service is running now (active) and set to start at boot (enabled). `systemctl enable --now` does both in one command.',
      ar: 'يتحقق من أن خدمة nginx تعمل الآن (active) ومضبوطة لتبدأ مع الإقلاع (enabled). والأمر `systemctl enable --now` يفعل الأمرين معاً.',
    },
    why: {
      en: 'Servers restart for kernel updates or provider maintenance. If nginx is not enabled, your site stays down after a reboot until someone starts it by hand.',
      ar: 'تُعاد تشغيل الخوادم بعد تحديثات النواة أو أعمال الصيانة لدى المزوّد. وإن لم يكن nginx مفعّلاً للإقلاع فسيبقى موقعك متوقفاً بعد إعادة التشغيل حتى يشغّله أحد يدوياً.',
    },
    hintNotes: {
      'systemctl status nginx': { en: 'Shows whether nginx is active (running) and enabled (starts at boot), with its latest log lines.', ar: 'يعرض هل nginx يعمل (active) ومفعّل للإقلاع (enabled)، مع آخر أسطر سجله.' },
      'sudo systemctl enable --now nginx': { en: 'Sets nginx to start at every boot and starts it right now.', ar: 'يضبط nginx ليبدأ مع كل إقلاع ويشغّله الآن مباشرة.' },
    },
    check: (m) => {
      const s = m.s.services.nginx;
      if (s?.active && s.enabled) return { pass: true };
      if (s?.active) return { pass: false, reason: { en: 'nginx runs but is not enabled at boot.', ar: 'nginx يعمل لكنه غير مفعّل عند الإقلاع.' } };
      return { pass: false, reason: { en: 'nginx is not running.', ar: 'nginx لا يعمل.' } };
    },
    sticky: (m) => !!m.s.services.nginx?.active && !!m.s.services.nginx.enabled,
  },
  {
    id: 's1.verify', stage: 1,
    title: { en: 'Check the site answers', ar: 'تحقق أن الموقع يردّ' },
    body: {
      en: 'Request the page and look for status 200 from nginx.',
      ar: 'اطلب الصفحة وتأكد من أن nginx يردّ بالحالة 200.',
    },
    hints: ['curl -I localhost', 'curl localhost', 'curl -I 203.0.113.10'],
    what: {
      en: 'Sends a web request to the server, just like a browser does, and shows what nginx answers. The status `200 OK` means the page was served successfully.',
      ar: 'يرسل طلب ويب إلى الخادم كما يفعل المتصفح، ويعرض ردّ nginx. والحالة `200 OK` تعني أن الصفحة قُدّمت بنجاح.',
    },
    why: {
      en: 'A running service does not prove the site works, so you check it the way a visitor would. Testing after each change catches problems before your users do.',
      ar: 'كون الخدمة تعمل لا يثبت أن الموقع يعمل، لذا تفحصه كما يفعل الزائر. والفحص بعد كل تغيير يكشف المشكلات قبل أن يلاحظها مستخدموك.',
    },
    hintNotes: {
      'curl -I localhost': { en: 'Asks this server for its page and shows only the headers, including the status code.', ar: 'يطلب الصفحة من هذا الخادم ويعرض الترويسات فقط، ومنها رمز الحالة.' },
      'curl localhost': { en: 'Fetches the whole page and prints its HTML.', ar: 'يجلب الصفحة كاملة ويعرض شيفرة HTML الخاصة بها.' },
      'curl -I 203.0.113.10': { en: "Asks for the page through the server's public IP address, the way a visitor would.", ar: 'يطلب الصفحة عبر عنوان IP العام للخادم، كما يفعل الزائر.' },
    },
    check: (m) => {
      const since = m.s.services.nginx?.startedAt ?? 0;
      return m.s.events.some((e) => e.t === 'http' && e.status === 200 && e.via === 'nginx' && e.at >= since)
        ? { pass: true }
        : { pass: false, reason: { en: 'No successful (200) request through nginx since it last started.', ar: 'لا يوجد طلب ناجح (200) عبر nginx منذ آخر تشغيل له.' } };
    },
  },
];
