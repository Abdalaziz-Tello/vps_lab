// Inline secret redaction for the command log. The logged line gets `[secret]`, the values go to the encrypted column.
// Rules work on the original line (spans), so secrets come back in line order whichever rule found them.

interface Span { start: number; end: number; repl: string; secret: string }

/** One shell word: quoted pieces and plain characters glued together (`-p'a b'`). */
const WORD = String.raw`(?:'[^']*'|"[^"]*"|[^\s'"|;&])+`;
const WORD_RE = new RegExp(WORD, 'g');

function unquote(tok: string): string {
  return tok.replace(/'([^']*)'|"([^"]*)"/g, (_m, a: string | undefined, b: string | undefined) => a ?? b ?? '');
}

/** The word's quote character when the whole word is one quoted string. */
function wholeQuote(tok: string): string {
  const q = tok[0];
  return (q === "'" || q === '"') && tok.length >= 2 && tok.endsWith(q) && !tok.slice(1, -1).includes(q) ? q : '';
}

/** Nothing worth logging: empty, already redacted, or a shell variable reference. */
function skippable(v: string): boolean {
  return v === '' || v === '[secret]' || v.startsWith('$');
}

/** A span replacing `tok` (a whole value) by `[secret]`, keeping surrounding quotes. */
function valueSpan(start: number, tok: string): Span | null {
  const q = wholeQuote(tok);
  const secret = q ? tok.slice(1, -1) : unquote(tok);
  if (skippable(secret)) return null;
  return { start, end: start + tok.length, repl: q ? `${q}[secret]${q}` : '[secret]', secret };
}

/** Like valueSpan for `user:secret` words: only the part after the first colon is replaced. */
function userPwSpan(start: number, tok: string, prefix = ''): Span | null {
  const q = wholeQuote(tok);
  const inner = q ? tok.slice(1, -1) : unquote(tok);
  const i = inner.indexOf(':');
  if (i < 0) return null;
  const secret = inner.slice(i + 1);
  if (skippable(secret)) return null;
  return { start: start - prefix.length, end: start + tok.length, repl: `${prefix}${q}${inner.slice(0, i + 1)}[secret]${q}`, secret };
}

// ---- variable names that hold secrets (typed `NAME=value` and saved environments use the same rule) ----
const SECRET_WORD = /PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|CREDENTIAL|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY/;
/** PASS as its own part (PASS, DB_PASS, PASS_FILE) or glued to a service prefix (DBPASS, PGPASS); never BYPASS, COMPASS. */
const PASS_PART = /^(?:DB|PG|MY|MYSQL|SQL|REDIS|MONGO|ROOT|ADMIN|USER|APP|SMTP|MAIL|FTP|LDAP|AMQP|RABBIT|VNC)?PASS$/;
/** AUTH_URL, AUTH_HOST… name where authentication happens, not the secret. */
const AUTH_PLAIN_TAIL = /^(?:URL|URI|HOST|PORT|TYPE|MODE|METHOD|ENABLED|PROVIDER|DOMAIN|PATH|ENDPOINT|SERVER|USER|USERNAME|SOCK)$/;

/** Whether a variable name looks like it holds a secret (DB_PASSWORD, PGPASS, MYSQL_PWD, API_KEY, REDIS_AUTH…). */
export function isSecretName(name: string): boolean {
  const n = name.toUpperCase();
  if (SECRET_WORD.test(n)) return true;
  const parts = n.split('_').filter(Boolean);
  const last = parts[parts.length - 1] ?? '';
  if (parts.some((p) => PASS_PART.test(p))) return true;
  if (parts.length > 1 && (last === 'PWD' || last === 'KEY')) return true;
  return parts.includes('AUTH') && !(parts.length > 1 && AUTH_PLAIN_TAIL.test(last));
}

interface Tok { text: string; start: number }

function tokens(args: string, base: number): Tok[] {
  return [...args.matchAll(WORD_RE)].map((m) => ({ text: m[0], start: base + (m.index ?? 0) }));
}

// ---- commands whose arguments carry a password ----
const COMMANDS: Record<string, (t: Tok[]) => (Span | null)[]> = {
  // `-pSECRET` only; `-p` followed by a space is the prompt flag and the next word a database name.
  mysql: (t) => t.filter((x) => /^-p./.test(x.text)).map((x) => valueSpan(x.start + 2, x.text.slice(2))),
  // Only sshpass's own options (before the first word): later `-p` belongs to ssh.
  sshpass: (t) => {
    for (let i = 0; i < t.length && t[i].text.startsWith('-'); i++) {
      const x = t[i].text;
      if (x === '-p') return t[i + 1] ? [valueSpan(t[i + 1].start, t[i + 1].text)] : [];
      if (x.startsWith('-p')) return [valueSpan(t[i].start + 2, x.slice(2))];
      if (x === '-f' || x === '-d') i++; // takes a value
    }
    return [];
  },
  htpasswd: (t) => {
    const flags = t.filter((x) => /^-[A-Za-z]/.test(x.text)).map((x) => x.text.slice(1)).join('');
    if (!flags.includes('b')) return [];
    const pos = t.filter((x) => !x.text.startsWith('-'));
    const need = flags.includes('n') ? 2 : 3; // [file] user password
    return pos.length >= need ? [valueSpan(pos[need - 1].start, pos[need - 1].text)] : [];
  },
  curl: (t) => {
    const out: (Span | null)[] = [];
    for (const [i, x] of t.entries()) {
      if (/^(-u|-U|--user|--proxy-user)$/.test(x.text)) {
        if (t[i + 1]) out.push(userPwSpan(t[i + 1].start, t[i + 1].text));
      } else if (/^--(user|proxy-user)=./.test(x.text)) {
        const p = x.text.indexOf('=') + 1;
        out.push(userPwSpan(x.start + p, x.text.slice(p), x.text.slice(0, p)));
      } else if (/^-[uU]./.test(x.text)) {
        out.push(userPwSpan(x.start + 2, x.text.slice(2), x.text.slice(0, 2)));
      }
    }
    return out;
  },
};
// useradd/usermod -p HASH, -pHASH, --password HASH, --password=HASH
COMMANDS.useradd = (t) => {
  const out: (Span | null)[] = [];
  for (const [i, x] of t.entries()) {
    if (x.text === '-p' || x.text === '--password') { if (t[i + 1]) out.push(valueSpan(t[i + 1].start, t[i + 1].text)); }
    else if (/^--password=./.test(x.text)) out.push(valueSpan(x.start + 11, x.text.slice(11)));
    else if (/^-[A-Za-z]*p./.test(x.text) && !x.text.startsWith('--')) {
      // -mp HASH style bundles end the option at p; only the plain `-pHASH` form is common
      if (/^-p./.test(x.text)) out.push(valueSpan(x.start + 2, x.text.slice(2)));
    } else if (/^-[A-Za-z]*p$/.test(x.text) && t[i + 1]) out.push(valueSpan(t[i + 1].start, t[i + 1].text));
  }
  return out;
};
COMMANDS.usermod = COMMANDS.useradd;
// redis-cli -a PASSWORD / --pass PASSWORD, `config set requirepass|masterauth PW`, `auth [user] PW`
COMMANDS['redis-cli'] = (t) => {
  const out: (Span | null)[] = [];
  const low = t.map((x) => x.text.toLowerCase());
  for (const [i, x] of t.entries()) if (/^(-a|--pass)$/.test(x.text) && t[i + 1]) out.push(valueSpan(t[i + 1].start, t[i + 1].text));
  const c = low.indexOf('config');
  if (c >= 0 && low[c + 1] === 'set') {
    for (let i = c + 2; i + 1 < t.length; i += 2) if (/^(requirepass|masterauth)$/.test(low[i])) out.push(valueSpan(t[i + 1].start, t[i + 1].text));
  }
  const au = low.indexOf('auth');
  if (au >= 0 && t.length > au + 1) out.push(valueSpan(t[t.length - 1].start, t[t.length - 1].text));
  return out;
};
// docker login -p PW / --password PW / -pPW / --password=PW (other subcommands' -p is a port)
const DOCKER_GLOBAL_VALUE = /^(?:-H|--host|--config|--context|-c|-l|--log-level)$/;
COMMANDS.docker = (t) => {
  let i = 0;
  for (; i < t.length && t[i].text.startsWith('-'); i++) if (DOCKER_GLOBAL_VALUE.test(t[i].text)) i++;
  if (t[i]?.text !== 'login') return [];
  const out: (Span | null)[] = [];
  for (let j = i + 1; j < t.length; j++) {
    const x = t[j].text;
    if (x === '-p' || x === '--password') { if (t[j + 1]) out.push(valueSpan(t[j + 1].start, t[j + 1].text)); j++; }
    else if (/^--password=./.test(x)) out.push(valueSpan(t[j].start + 11, x.slice(11)));
    else if (/^-p./.test(x)) out.push(valueSpan(t[j].start + 2, x.slice(2)));
  }
  return out;
};
COMMANDS.mysqladmin = COMMANDS.mysql;
COMMANDS.mysqldump = COMMANDS.mysql;

// ---- where a command word may stand ----
const WRAP = String.raw`(?:(?:sudo|doas|env|nohup|time|exec|command)\s+(?:-[A-Za-z-]+(?:\s+(?!-)\S+)?\s+|[A-Za-z_]\w*=\S*\s+)*|[A-Za-z_]\w*=\S*\s+)`;
const SEP = String.raw`(?:^|[|;&(]\s*|\b(?:do|then|else)\s+|(?:\b(?:ba|z|da)?sh\s+(?:-[a-z]+\s+)*)?-c\s+['"]\s*)`;
const DOCKER = String.raw`docker(?:\s+compose)?\s+exec\s+(?:-[uew]\s+\S+\s+|--(?:user|env|workdir)(?:=\S+|\s+\S+)\s+|-\S+\s+)*\S+\s+`;
const POSITION_RE = new RegExp(`${SEP}${WRAP}*(?:${DOCKER})?(?:\\S*/)?$`);

/** Whether the text before a command word leaves it in command position (start, after sudo/env, pipes, `-c '`, docker exec). */
function atCommandPosition(prefix: string): boolean {
  return POSITION_RE.test(prefix);
}

// The arguments are captured in a lookahead, so a command word inside another's arguments (`docker exec db mysql -pX`)
// is matched too; atCommandPosition decides whether it counts.
const CMD_RE = new RegExp(String.raw`(?<![\w.-])(${Object.keys(COMMANDS).join('|')})(?=\s)(?=((?:'[^']*'|"[^"]*"|[^|;&\n'"])*))`, 'g');

// ---- patterns on the raw text ----
type Rule = { re: RegExp; span(m: RegExpExecArray, ind: [number, number][]): Span | null };
const RULES: Rule[] = [
  // CREATE USER x WITH PASSWORD 'pw'  /  IDENTIFIED [WITH plugin] BY 'pw'
  {
    re: /\b(?:PASSWORD|IDENTIFIED\s+(?:WITH\s+\w+\s+)?BY)\s+(['"])((?:(?!\1).)*)\1/gid,
    span: (m, ind) => (skippable(m[2]) ? null : { start: ind[2][0], end: ind[2][1], repl: '[secret]', secret: m[2] }),
  },
  // MySQL: SET PASSWORD [FOR user] = 'pw'  /  = PASSWORD('pw')
  {
    re: /\bSET\s+PASSWORD(?:\s+FOR\s+\S+)?\s*=\s*(?:PASSWORD\s*\(\s*)?(['"])((?:(?!\1).)*)\1/gid,
    span: (m, ind) => (skippable(m[2]) ? null : { start: ind[2][0], end: ind[2][1], repl: '[secret]', secret: m[2] }),
  },
  // NAME=value under a secret name (isSecretName): DB_PASSWORD=, PGPASS=, MYSQL_PWD=, API_TOKEN=, -e REDIS_AUTH=, and
  // flags like --password=, --api-key=, --auth-token= (dashes read as underscores). Only `NAME=` is consumed (the value
  // is a lookahead), so a plain variable's quoted value is still searched.
  {
    re: new RegExp(String.raw`\b([A-Za-z0-9_][A-Za-z0-9_-]*)=(?=(${WORD}))`, 'gd'),
    span: (m, ind) => (isSecretName(m[1].replace(/-/g, '_')) ? valueSpan(ind[2][0], m[2]) : null),
  },
  // scheme://user:secret@host, scheme://:secret@host
  {
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]*:([^\s@/'"]+)@/gid,
    span: (m, ind) => (skippable(m[1]) ? null : { start: ind[1][0], end: ind[1][1], repl: '[secret]', secret: m[1] }),
  },
  // https://token@host (a bare userinfo on http(s) is a token; other schemes like ssh://git@ are just user names)
  {
    re: /\bhttps?:\/\/([^\s:/@'"]+)@/gid,
    span: (m, ind) => (skippable(m[1]) ? null : { start: ind[1][0], end: ind[1][1], repl: '[secret]', secret: m[1] }),
  },
];

// ... | chpasswd / sudo [-opts] -S / passwd --stdin
const SUDO_OPTS = String.raw`(?:-[A-Za-z]+(?:\s+[^\s-]\S*)?\s+)*?`;
const PIPE_TARGET = String.raw`\s*\|\s*(?:(?:sudo\s+(?:-[A-Za-z]+\s+)*)?(chpasswd|passwd(?:\s+(?:--stdin|[A-Za-z_][\w.-]*))*)\b(?![-\w.])|sudo\s+${SUDO_OPTS}-[A-Za-z]*S[A-Za-z]*(?=\s|$)|(?:sudo\s+(?:-[A-Za-z]+\s+)*)?docker\s+login\b[^|;&\n]*?\s--password-stdin\b)`;
const ECHO_RE = new RegExp(String.raw`\becho\s+(?:-[neE]+\s+)*(${WORD})${PIPE_TARGET}`, 'gd');
// printf 'pw\n' | ...   and   printf '%s\n' pw | ...
const PRINTF_RE = new RegExp(String.raw`\bprintf\s+(${WORD})(?:\s+(${WORD}))?${PIPE_TARGET}`, 'gd');
const HERESTRING_RE = new RegExp(String.raw`\bchpasswd\s*<<<\s*(${WORD})`, 'gd');

function indices(m: RegExpExecArray): [number, number][] {
  return (m as unknown as { indices: [number, number][] }).indices;
}

/** Replaces inline passwords in a command line by `[secret]` and returns them in the order they appear. */
export function redactSecrets(line: string): { line: string; secrets: string[] } {
  const spans: Span[] = [];
  const add = (s: Span | null) => { if (s) spans.push(s); };

  for (const rule of RULES) {
    for (const m of line.matchAll(rule.re)) add(rule.span(m, indices(m)));
  }
  for (const m of line.matchAll(CMD_RE)) {
    if (!atCommandPosition(line.slice(0, m.index ?? 0))) continue;
    const handler = COMMANDS[m[1]];
    const argsStart = (m.index ?? 0) + m[1].length;
    for (const s of handler(tokens(m[2], argsStart))) add(s);
  }
  for (const m of line.matchAll(ECHO_RE)) {
    const [start] = indices(m)[1];
    add(m[2] === 'chpasswd' ? userPwSpan(start, m[1]) : valueSpan(start, m[1]));
  }
  for (const m of line.matchAll(PRINTF_RE)) {
    const ind = indices(m);
    const chp = m[3] === 'chpasswd';
    if (m[1].includes('%')) { // the format has placeholders: the secret is the argument
      if (m[2] && ind[2]) add(chp ? userPwSpan(ind[2][0], m[2]) : valueSpan(ind[2][0], m[2]));
    } else {
      const q = wholeQuote(m[1]);
      const inner = q ? m[1].slice(1, -1) : m[1];
      const nl = inner.endsWith('\\n') ? '\\n' : '';
      const secret = unquote(nl ? inner.slice(0, -2) : inner);
      if (chp) {
        const i = secret.indexOf(':');
        const pw = i < 0 ? '' : secret.slice(i + 1);
        if (!skippable(pw)) add({ start: ind[1][0], end: ind[1][1], repl: `${q}${secret.slice(0, i + 1)}[secret]${nl}${q}`, secret: pw });
      } else if (!skippable(secret)) add({ start: ind[1][0], end: ind[1][1], repl: `${q}[secret]${nl}${q}`, secret });
    }
  }
  for (const m of line.matchAll(HERESTRING_RE)) add(userPwSpan(indices(m)[1][0], m[1]));

  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '';
  let at = 0;
  const secrets: string[] = [];
  for (const s of spans) {
    if (s.start < at) continue; // overlaps a span already taken
    out += line.slice(at, s.start) + s.repl;
    at = s.end;
    secrets.push(s.secret);
  }
  return { line: out + line.slice(at), secrets };
}
