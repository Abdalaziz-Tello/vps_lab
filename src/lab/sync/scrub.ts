// What leaves memory (localStorage, the server): typed lines redacted, secret-named variables and URL credentials
// removed. The in-memory machine keeps everything.
import type { Machine } from '../core/machine';
import { redactSecrets, isSecretName } from './redact';

const redactMemo = new Map<string, string>();
function redactLine(line: string): string {
  let r = redactMemo.get(line);
  if (r === undefined) {
    r = redactSecrets(line).line;
    if (redactMemo.size > 5000) redactMemo.clear();
    redactMemo.set(line, r);
  }
  return r;
}

/** `https://user:pw@host` / `https://token@host` -> `https://[secret]@host`. */
function scrubUrl(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/i, '$1[secret]@');
}

/** A variable value: drop whole when the name looks secret, else let the redaction rules clean embedded secrets. */
function scrubEnvValue(name: string, value: string): string | null {
  if (isSecretName(name)) return null;
  const line = redactSecrets(`${name}=${value}`).line;
  return line.startsWith(`${name}=`) ? scrubUrl(line.slice(name.length + 1)) : value;
}

/** A stored environment: secret-named values become '[secret]' (a database seed treats it as unset), the rest is cleaned. */
export function scrubEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, scrubEnvValue(k, v) ?? '[secret]']));
}

/**
 * Serialized state for storage and the server. Typed command lines (history, cmd events), exported variables,
 * container/pm2/image environments (secret-named values, see isSecretName) and URLs with credentials can hold
 * secrets, so those are scrubbed in the copy that leaves memory. The in-memory machine keeps them (up-arrow recall,
 * `$DB_PASSWORD` keep working in this session).
 */
export function serializeForStorage(m: Machine): string {
  const s = m.s;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.session.env)) {
    const c = scrubEnvValue(k, v);
    if (c !== null) env[k] = c;
  }
  m.s = {
    ...s,
    session: { ...s.session, env, history: s.session.history.map(redactLine) },
    events: s.events.map((e) => {
      if (e.t === 'cmd') return { ...e, line: redactLine(e.line) };
      if (e.t === 'http') return { ...e, url: scrubUrl(e.url) };
      return e;
    }),
    // pm2 and image environments follow the same rule as containers (a secret-named value becomes '[secret]')
    pm2: s.pm2.map((a) => (a.env ? { ...a, env: scrubEnv(a.env) } : a)),
    docker: {
      ...s.docker,
      images: s.docker.images.map((i) => (i.env ? { ...i, env: scrubEnv(i.env) } : i)),
      // secret-named values become '[secret]' (the database seed treats it as unset); the rest is kept, URL
      // credentials removed, so a restarted container still gets its PORT, NODE_ENV…
      containers: s.docker.containers.map((c) => ({ ...c, env: scrubEnv(c.env ?? {}) })),
    },
  };
  try { return m.serialize(); } finally { m.s = s; }
}
