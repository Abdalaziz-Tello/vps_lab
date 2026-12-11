// "What happened?": turns terminal error text into a short bilingual explanation. First matching entry wins,
// so specific entries come before general ones. Arabic: simple MSA, command names and paths stay Latin in backticks.
export type Text = { en: string; ar: string };
type Maker = string | ((m: RegExpExecArray) => string);
export interface ExplainEntry { id: string; re: RegExp; en: Maker; ar: Maker }

const run = (v: Maker, m: RegExpExecArray): string => (typeof v === 'function' ? v(m) : v);

export const EXPLAIN_TABLE: ExplainEntry[] = [
  {
    id: 'cmd-not-found-install',
    re: /Command '([^']+)' not found, but can be installed with:[\s\S]*?apt install (\S+)/,
    en: (m) => `\`${m[1]}\` is not installed. Install the package that provides it: \`sudo apt install ${m[2]}\`.`,
    ar: (m) => `الأمر \`${m[1]}\` غير مثبّت. ثبّت الحزمة التي تحتويه: \`sudo apt install ${m[2]}\`.`,
  },
  {
    id: 'cmd-not-found',
    re: /(?:^|[\s:])([^\s:]+): command not found/m,
    en: (m) => `The shell does not know a command named \`${m[1]}\`. Check the spelling, or the program may not be installed (try \`apt search ${m[1]}\`).`,
    ar: (m) => `لا يعرف bash هذا الأمر: \`${m[1]}\`. تحقق من الإملاء، وقد يكون البرنامج غير مثبّت (جرّب \`apt search ${m[1]}\`).`,
  },
  {
    id: 'apt-lock-perm',
    re: /Could not open lock file \/var\/lib\/dpkg\/lock|are you root\?/,
    en: 'apt needs administrator rights. Run it again with `sudo` in front, for example `sudo apt update`.',
    ar: 'يحتاج `apt` إلى صلاحيات المدير. أعد الأمر مع `sudo` في أوله، مثل `sudo apt update`.',
  },
  {
    id: 'apt-lists-lock-perm',
    re: /Could not open lock file \/var\/lib\/apt\/lists\/lock|Unable to lock directory/,
    en: 'apt cannot write its package lists without administrator rights. Run it with `sudo`.',
    ar: 'لا يستطيع `apt` كتابة قوائم الحزم دون صلاحيات المدير. شغّله مع `sudo`.',
  },
  {
    id: 'apt-lock-held',
    re: /Could not get lock \/var\/(?:lib|cache)\/(?:dpkg|apt)/,
    en: 'Another program (often an automatic update) is using apt right now. Wait a minute and run the command again. Do not delete the lock files.',
    ar: 'برنامج آخر (غالباً تحديث تلقائي) يستخدم `apt` الآن. انتظر دقيقة ثم أعد الأمر، ولا تحذف ملفات القفل.',
  },
  {
    id: 'apt-no-package',
    re: /Unable to locate package/,
    en: 'apt does not know a package with that name. Check the spelling, run `sudo apt update`, then try `apt search` with part of the name.',
    ar: 'لا يعرف `apt` حزمة بهذا الاسم. تحقق من الإملاء، ونفّذ `sudo apt update`، ثم جرّب `apt search` مع جزء من الاسم.',
  },
  {
    id: 'apt-no-candidate',
    re: /has no installation candidate/,
    en: 'The package name is known but it cannot be installed from your current sources. Run `sudo apt update` and check the name with `apt search`.',
    ar: 'اسم الحزمة معروف لكن لا يمكن تثبيتها من المصادر الحالية. نفّذ `sudo apt update` وتأكد من الاسم بـ `apt search`.',
  },
  {
    id: 'dpkg-superuser',
    re: /requires superuser privilege/,
    en: 'This command changes the system, so it needs administrator rights. Put `sudo` in front of it.',
    ar: 'هذا الأمر يغيّر النظام فيحتاج صلاحيات المدير. ضع `sudo` في أوله.',
  },
  {
    id: 'sudo-not-in',
    re: /is not in the sudoers file/,
    en: 'This user is not allowed to use `sudo`. Log in as a user in the `sudo` group, or as root run `usermod -aG sudo USER`.',
    ar: 'هذا المستخدم غير مسموح له باستخدام `sudo`. ادخل بمستخدم ضمن مجموعة `sudo`، أو نفّذ بحساب root الأمر `usermod -aG sudo USER`.',
  },
  {
    id: 'sudoers-broken',
    re: /^(?:sudo|visudo): [^\n]*(?:parse error|world writable|is owned by|no valid sudoers sources|sudoers_audit)|^>>> [^\n]*syntax error near line/m,
    en: 'sudo cannot read `/etc/sudoers` (it is broken or has wrong permissions). Always edit it with `visudo`. If sudo is broken, fix it as root or from the provider console.',
    ar: 'لا يستطيع `sudo` قراءة `/etc/sudoers` (الملف تالف أو صلاحياته خاطئة). عدّله دائماً بـ `visudo`. إن تعطل `sudo` فأصلحه بحساب root أو من لوحة المزود.',
  },
  {
    id: 'sudo-wrong-pw',
    re: /Sorry, try again|incorrect password attempt/,
    en: 'The password was wrong. Type the password of the user you are logged in as. Nothing appears on screen while you type it.',
    ar: 'كلمة المرور خاطئة. اكتب كلمة مرور المستخدم الذي دخلت به. لا يظهر شيء على الشاشة أثناء الكتابة.',
  },
  {
    id: 'sudo-needs-pw',
    re: /sudo: a password is required/,
    en: 'sudo needs a password here but cannot ask for it. Run `sudo` normally (without `-n` or `-S`) and type the password.',
    ar: 'يحتاج `sudo` إلى كلمة مرور هنا لكنه لا يستطيع طلبها. شغّله بالشكل المعتاد (دون `-n` أو `-S`) واكتب كلمة المرور.',
  },
  {
    id: 'su-auth-fail',
    re: /Authentication failure/,
    en: 'The password is wrong, or that user has no password yet. Set one with `sudo passwd USER`, or use `sudo -iu USER` instead of `su`.',
    ar: 'كلمة المرور خاطئة، أو لا توجد كلمة مرور لهذا المستخدم بعد. عيّن واحدة بـ `sudo passwd USER`، أو استخدم `sudo -iu USER` بدل `su`.',
  },
  {
    id: 'nginx-args',
    re: /\[emerg\][^\n]*invalid number of arguments/,
    en: 'A directive in the nginx config is missing its value. Open the file and line named in the message and complete it.',
    ar: 'يوجد في إعداد nginx أمر ينقصه المعامل. افتح الملف والسطر المذكورين في الرسالة وأكمله.',
  },
  {
    id: 'nginx-semicolon',
    re: /\[emerg\][^\n]*is not terminated by ";"/,
    en: 'A line in the nginx config is missing its `;` at the end. Fix the line named in the message.',
    ar: 'في أحد أسطر إعداد nginx تنقص `;` في نهايته. أصلح السطر المذكور في الرسالة.',
  },
  {
    id: 'nginx-brace',
    re: /\[emerg\][^\n]*unexpected "\}"/,
    en: 'There is an extra `}` or a missing `;` just before it. Check the lines near the one named in the message.',
    ar: 'يوجد `}` زائد أو ينقص `;` قبله مباشرة. افحص الأسطر القريبة من السطر المذكور في الرسالة.',
  },
  {
    id: 'nginx-eof',
    re: /\[emerg\][^\n]*unexpected end of file, expecting "\}"/,
    en: 'A `{` was never closed with `}`. Add the missing `}` in the nginx config.',
    ar: 'فُتح `{` ولم يُغلق بـ `}`. أضف `}` الناقصة في إعداد nginx.',
  },
  {
    id: 'nginx-unknown-directive',
    re: /\[emerg\][^\n]*unknown directive/,
    en: 'nginx does not know that directive name. Check the spelling (a typo is the usual cause) and that it is in the right place.',
    ar: 'لا يعرف nginx اسم هذا الأمر. تحقق من الإملاء (الخطأ المطبعي هو السبب المعتاد) ومن مكانه في الملف.',
  },
  {
    id: 'nginx-url-prefix',
    re: /\[emerg\][^\n]*invalid URL prefix/,
    en: 'The address in `proxy_pass` must start with `http://` (or `https://`), for example `proxy_pass http://127.0.0.1:3000;`.',
    ar: 'يجب أن يبدأ العنوان في `proxy_pass` بـ `http://` (أو `https://`)، مثل `proxy_pass http://127.0.0.1:3000;`.',
  },
  {
    id: 'nginx-upstream',
    re: /\[emerg\][^\n]*host not found in upstream/,
    en: 'nginx cannot resolve the host name in `proxy_pass`. Use an address like `127.0.0.1:3000`, or make sure the name is defined (for example in `/etc/hosts`).',
    ar: 'لا يستطيع nginx تحويل اسم المضيف في `proxy_pass` إلى عنوان. استخدم عنواناً مثل `127.0.0.1:3000`، أو تأكد من تعريف الاسم (مثلاً في `/etc/hosts`).',
  },
  {
    id: 'nginx-bind',
    re: /bind\(\) to [^\n]* failed \(98: Address already in use\)/,
    en: 'Another program is already listening on that port. Find it with `sudo ss -tlnp`, stop it, then start nginx again.',
    ar: 'برنامج آخر يستمع على هذا المنفذ بالفعل. اعثر عليه بـ `sudo ss -tlnp` وأوقفه ثم شغّل nginx من جديد.',
  },
  {
    id: 'nginx-dup-default',
    re: /\[emerg\][^\n]*duplicate default server/,
    en: 'Two server blocks are marked `default_server` for the same port. Keep it in only one of them (often remove the default site from `sites-enabled`).',
    ar: 'كتلتا server معلَّمتان بـ `default_server` لنفس المنفذ. أبقها في واحدة فقط (وغالباً احذف الموقع الافتراضي من `sites-enabled`).',
  },
  {
    id: 'nginx-log-perm',
    re: /nginx: \[(?:alert|emerg)\][^\n]*open\(\) "[^"]+" failed \(13: Permission denied\)/,
    en: 'nginx cannot write its log or pid file without root rights. Run it with `sudo` (or use `sudo systemctl restart nginx`).',
    ar: 'لا يستطيع nginx الكتابة في ملف السجل أو ملف pid دون صلاحيات root. شغّله مع `sudo` (أو استخدم `sudo systemctl restart nginx`).',
  },
  {
    id: 'nginx-open-missing',
    re: /nginx: \[emerg\][^\n]*open\(\) "[^"]+" failed \(2: No such file or directory\)/,
    en: 'nginx tried to open a file that does not exist (an `include` or similar). Check the path in the config and that the file is there with `ls`.',
    ar: 'حاول nginx فتح ملف غير موجود (مثل `include`). تحقق من المسار في الإعداد ومن وجود الملف بالأمر `ls`.',
  },
  {
    id: 'job-failed',
    re: /Job for (\S+) failed/,
    en: (m) => `The service \`${m[1].replace(/\.service$/, '')}\` could not start. Read the reason with \`systemctl status ${m[1]}\` and \`journalctl -xeu ${m[1]}\`.`,
    ar: (m) => `تعذّر تشغيل الخدمة \`${m[1].replace(/\.service$/, '')}\`. اقرأ السبب بـ \`systemctl status ${m[1]}\` و \`journalctl -xeu ${m[1]}\`.`,
  },
  {
    id: 'unit-not-found',
    re: /Unit (\S+?)(?:\.service)? (?:not found|could not be found)/,
    en: (m) => `There is no service named \`${m[1]}\`. Check the name, and make sure its package is installed.`,
    ar: (m) => `لا توجد خدمة باسم \`${m[1]}\`. تحقق من الاسم ومن تثبيت حزمتها.`,
  },
  {
    id: 'ufw-profile',
    re: /ERROR: Could not find a profile matching/,
    en: 'That ufw application profile does not exist. Profiles appear after the package is installed: check the names with `sudo ufw app list`.',
    ar: 'ملف التطبيق هذا غير موجود في ufw. تظهر الملفات بعد تثبيت الحزمة: اعرض الأسماء بـ `sudo ufw app list`.',
  },
  {
    id: 'ssh-publickey',
    re: /Permission denied \(publickey[^)]*\)/,
    en: (m) => /password/.test(m[0])
      ? 'The server rejected your key and your password (or the user has no password). Check the user name and the password; better, put your public key in `~/.ssh/authorized_keys` of that user.'
      : 'The server accepts only keys and rejected yours (or you offered none). Put your public key in `~/.ssh/authorized_keys` of that user and check the user name.',
    ar: (m) => /password/.test(m[0])
      ? 'رفض الخادم مفتاحك وكلمة المرور (أو ليس للمستخدم كلمة مرور). تحقق من اسم المستخدم وكلمة المرور؛ والأفضل أن تضع مفتاحك العام في `~/.ssh/authorized_keys` لهذا المستخدم.'
      : 'يقبل الخادم المفاتيح فقط ورفض مفتاحك (أو لم ترسل مفتاحاً). ضع مفتاحك العام في `~/.ssh/authorized_keys` لهذا المستخدم وتحقق من اسم المستخدم.',
  },
  {
    id: 'ssh-timeout',
    re: /ssh: connect to host [^\n]*Connection timed out/,
    en: 'The packets got no answer. Most often the firewall blocks the port: from the provider console allow it, for example `sudo ufw allow OpenSSH`. Also check the IP address.',
    ar: 'لم يصل أي ردّ. غالباً الجدار الناري يحجب المنفذ: من لوحة المزود اسمح به، مثل `sudo ufw allow OpenSSH`. وتحقق أيضاً من عنوان IP.',
  },
  {
    id: 'ssh-refused',
    re: /ssh: connect to host [^\n]*Connection refused/,
    en: 'The server answered but nothing accepts SSH on that port. Check that ssh is running (`systemctl status ssh`) and that you use the right port.',
    ar: 'ردّ الخادم لكن لا شيء يقبل SSH على هذا المنفذ. تحقق من عمل الخدمة (`systemctl status ssh`) ومن رقم المنفذ.',
  },
  {
    id: 'curl-7',
    re: /curl: \(7\)|Failed to connect to [^\n]*Couldn't connect to server/,
    en: 'Nothing is listening on that address and port. See what listens with `sudo ss -tlnp`, and check the service you expect (for port 80: `systemctl status nginx`).',
    ar: 'لا شيء يستمع على هذا العنوان والمنفذ. اعرض ما يستمع بـ `sudo ss -tlnp` وافحص الخدمة المتوقعة (للمنفذ 80: `systemctl status nginx`).',
  },
  {
    id: 'curl-resolve',
    re: /Could not resolve host/,
    en: 'The host name could not be turned into an address. Check the spelling of the name, or use the IP address instead.',
    ar: 'تعذّر تحويل اسم المضيف إلى عنوان. تحقق من إملاء الاسم، أو استخدم عنوان IP بدلاً منه.',
  },
  {
    id: 'http-502',
    re: /<title>502 Bad Gateway<\/title>/,
    en: 'nginx works, but the app behind it (the `proxy_pass` target) is not answering. Start the app and check the address and port in `proxy_pass`.',
    ar: 'nginx يعمل لكن التطبيق خلفه (هدف `proxy_pass`) لا يردّ. شغّل التطبيق وتحقق من العنوان والمنفذ في `proxy_pass`.',
  },
  {
    id: 'http-504',
    re: /<title>504 Gateway Time-out<\/title>/,
    en: 'nginx waited too long for the app behind it. Check that the app is running and not stuck.',
    ar: 'انتظر nginx طويلاً ردّ التطبيق خلفه. تحقق من أن التطبيق يعمل وغير معلّق.',
  },
  {
    id: 'http-403',
    re: /<title>403 Forbidden<\/title>/,
    en: 'nginx found the place but may not serve it. Check that there is an index file, that `root` is right, and that `www-data` can read the files (`ls -l`).',
    ar: 'وجد nginx المكان لكنه لا يستطيع تقديمه. تحقق من وجود ملف index ومن `root` ومن أن `www-data` يقرأ الملفات (`ls -l`).',
  },
  {
    id: 'http-404',
    re: /<title>404 Not Found<\/title>/,
    en: 'nginx has no file for that address. Check the `root` and `location` settings and that the file exists.',
    ar: 'لا يجد nginx ملفاً لهذا العنوان. تحقق من `root` و `location` ومن وجود الملف.',
  },
  {
    id: 'docker-sock',
    re: /permission denied while trying to connect to the (?:Docker daemon socket|docker API)/i,
    en: 'Your user cannot talk to Docker. Use `sudo`, or add yourself to the group: `sudo usermod -aG docker $USER`, then log out and in again.',
    ar: 'مستخدمك لا يستطيع التحدث مع Docker. استخدم `sudo`، أو أضف نفسك للمجموعة: `sudo usermod -aG docker $USER` ثم اخرج وادخل من جديد.',
  },
  {
    id: 'docker-port',
    re: /port is already allocated/,
    en: 'That host port is already used by another container or program. Pick a different port on the left of `-p`, or stop the other one (`docker ps`).',
    ar: 'هذا المنفذ مستخدم من حاوية أو برنامج آخر. اختر منفذاً مختلفاً على يسار `-p`، أو أوقف الآخر (`docker ps`).',
  },
  {
    id: 'docker-pull',
    re: /pull access denied/,
    en: 'Docker cannot find or pull that image. Check the image name and tag, or run `docker login` if it is private.',
    ar: 'لا يستطيع Docker العثور على هذه الصورة أو سحبها. تحقق من اسم الصورة ووسمها، أو نفّذ `docker login` إن كانت خاصة.',
  },
  {
    id: 'git-repo',
    re: /fatal: repository .* not found/,
    en: 'git cannot find that repository. Check the URL for typos; a private repository also needs access.',
    ar: 'لا يجد git هذا المستودع. تحقق من الرابط؛ والمستودع الخاص يحتاج أيضاً إلى صلاحية وصول.',
  },
  {
    id: 'npm-script',
    re: /Missing script: "?([^"\n]+)"?/,
    en: (m) => `\`package.json\` has no script named \`${m[1]}\`. See the available ones with \`npm run\`, or add it under "scripts".`,
    ar: (m) => `لا يوجد في \`package.json\` سكربت باسم \`${m[1]}\`. اعرض المتاح بـ \`npm run\`، أو أضفه ضمن "scripts".`,
  },
  {
    id: 'vim-e37',
    re: /E37: No write since last change/,
    en: 'You have unsaved changes. Save and quit with `:wq`, or throw them away with `:q!`.',
    ar: 'لديك تعديلات غير محفوظة. احفظ واخرج بـ `:wq`، أو تخلَّ عنها بـ `:q!`.',
  },
  {
    id: 'vim-e45',
    re: /E45: 'readonly' option is set/,
    en: 'The file is open read-only. Quit with `:q!` and open it again with `sudo`, or try `:w!`.',
    ar: 'الملف مفتوح للقراءة فقط. اخرج بـ `:q!` وافتحه من جديد مع `sudo`، أو جرّب `:w!`.',
  },
  {
    id: 'vim-e212',
    re: /E212: Can't open file for writing/,
    en: 'You have no permission to write this file. Quit with `:q!` and open it again with `sudo vim`.',
    ar: 'ليست لديك صلاحية الكتابة في هذا الملف. اخرج بـ `:q!` وافتحه من جديد بـ `sudo vim`.',
  },
  {
    id: 'nano-write',
    re: /Error writing [^\n]*Permission denied/,
    en: 'You have no permission to write this file. Exit nano and open the file again with `sudo nano`.',
    ar: 'ليست لديك صلاحية الكتابة في هذا الملف. اخرج من nano وافتح الملف من جديد بـ `sudo nano`.',
  },
  {
    id: 'syntax-token',
    re: /syntax error near unexpected token/,
    en: 'The shell cannot parse the command. Look for a missing or extra quote, parenthesis or `;`, or text pasted by mistake.',
    ar: 'لا تستطيع الطرفية فهم الأمر. ابحث عن علامة اقتباس أو قوس أو `;` ناقصة أو زائدة، أو نص ملصق بالخطأ.',
  },
  {
    id: 'cd-missing',
    re: /cd: [^\n]*: No such file or directory/,
    en: 'That folder does not exist. Check the spelling (case matters) and look around with `ls` and `pwd`.',
    ar: 'هذا المجلد غير موجود. تحقق من الإملاء (حالة الأحرف مهمة) وتفقّد المكان بـ `ls` و `pwd`.',
  },
  {
    id: 'no-such-file',
    re: /No such file or directory/,
    en: 'That file or folder does not exist. Check the path and spelling (case matters) with `ls`.',
    ar: 'هذا الملف أو المجلد غير موجود. تحقق من المسار والإملاء (حالة الأحرف مهمة) بالأمر `ls`.',
  },
  {
    id: 'is-dir',
    re: /Is a directory/,
    en: 'That path is a folder, but the command expected a file. Use a file inside it, or add `-r` if the command supports folders.',
    ar: 'هذا المسار مجلد لكن الأمر يتوقع ملفاً. استخدم ملفاً بداخله، أو أضف `-r` إن كان الأمر يدعم المجلدات.',
  },
  {
    id: 'not-dir',
    re: /Not a directory/,
    en: 'Part of the path is a file, not a folder. Check the path with `ls -l`.',
    ar: 'جزء من المسار ملف وليس مجلداً. تحقق من المسار بـ `ls -l`.',
  },
  {
    id: 'file-exists',
    re: /File exists/,
    en: 'Something with that name already exists. Choose another name, or remove the old one first if you are sure.',
    ar: 'يوجد شيء بهذا الاسم بالفعل. اختر اسماً آخر، أو احذف القديم أولاً إن كنت متأكداً.',
  },
  {
    id: 'dir-not-empty',
    re: /Directory not empty/,
    en: 'The folder still has files in it. Look inside with `ls`, or remove all of it with `rm -r` if you are sure.',
    ar: 'ما زال في المجلد ملفات. اطّلع عليها بـ `ls`، أو احذف الكل بـ `rm -r` إن كنت متأكداً.',
  },
  {
    id: 'op-not-permitted',
    re: /Operation not permitted/,
    en: 'Only root (or the owner) may do this. Try again with `sudo`.',
    ar: 'هذا مسموح لـ root (أو لمالك الملف) فقط. جرّب مرة أخرى مع `sudo`.',
  },
  {
    id: 'git-dest-exists',
    re: /fatal: destination path '[^']*' already exists and is not an empty directory/,
    en: 'The target folder already exists and has files in it, so git will not clone into it. Pick another folder name, or use `cd` into the existing project and run `git pull` there.',
    ar: 'المجلد الهدف موجود وفيه ملفات، لذلك لن ينسخ git إليه. اختر اسم مجلد آخر، أو ادخل إلى مجلد المشروع بـ `cd` ونفّذ `git pull` هناك.',
  },
  {
    id: 'keygen-exists',
    re: /\/\.ssh\/\S+ already exists\.|^\S*id_\w+ already exists\./m,
    en: 'A key with that file name already exists. Answer `n` to keep it (your old key keeps working), or choose another file with `ssh-keygen -f NAME`. Overwriting replaces the old key for good.',
    ar: 'يوجد مفتاح بهذا الاسم بالفعل. أجب `n` للإبقاء عليه (يبقى مفتاحك القديم صالحاً)، أو اختر ملفاً آخر بـ `ssh-keygen -f NAME`. الاستبدال يلغي المفتاح القديم نهائياً.',
  },
  {
    id: 'eaddrinuse',
    re: /EADDRINUSE/,
    en: 'Another process already uses that port. Find it with `sudo ss -tlnp`, then stop the old process (or the old pm2 app) before starting this one.',
    ar: 'عملية أخرى تستخدم هذا المنفذ بالفعل. اعثر عليها بـ `sudo ss -tlnp` ثم أوقف العملية القديمة (أو تطبيق pm2 القديم) قبل تشغيل هذه.',
  },
  {
    id: 'user-exists',
    re: /(?:user|group) [`']?[\w.-]+'? already exists/,
    en: 'That user or group already exists. Choose another name, or use the existing one.',
    ar: 'هذا المستخدم أو المجموعة موجود بالفعل. اختر اسماً آخر، أو استخدم الموجود.',
  },
  {
    id: 'user-missing',
    re: /(?:user|group) '?`?[\w.-]+'? does not exist/,
    en: 'That user or group does not exist yet. Check the name with `getent passwd` or create it first.',
    ar: 'هذا المستخدم أو المجموعة غير موجود بعد. تحقق من الاسم بـ `getent passwd` أو أنشئه أولاً.',
  },
  {
    id: 'perm-denied',
    re: /Permission denied/,
    en: 'You do not have permission for this. Run it with `sudo`, or check the owner and permissions with `ls -l`.',
    ar: 'ليست لديك صلاحية لهذا. شغّله مع `sudo`، أو افحص المالك والصلاحيات بـ `ls -l`.',
  },
];

/** The first table entry that matches, with its text filled in. */
export function explainEntry(stderrText: string): ({ id: string } & Text) | null {
  if (!stderrText) return null;
  for (const e of EXPLAIN_TABLE) {
    const m = e.re.exec(stderrText);
    if (m) return { id: e.id, en: run(e.en, m), ar: run(e.ar, m) };
  }
  return null;
}

export function explain(stderrText: string): Text | null {
  const e = explainEntry(stderrText);
  return e ? { en: e.en, ar: e.ar } : null;
}
