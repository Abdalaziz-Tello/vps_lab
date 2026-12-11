// "Last login" line shown at session start.
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** ctime-style date in UTC: `Mon Nov 30 10:02:11 2026`; the day is space-padded (`Nov  3`). */
export function loginDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

/**
 * The line for the previous session (null on the first-ever login), and records this session as the new "last login".
 */
export function lastLoginLine(session: { lastLogin?: number }, now: number): string | null {
  const prev = session.lastLogin;
  session.lastLogin = now;
  return prev === undefined ? null : `Last login: ${loginDate(prev)} from 198.51.100.7`;
}
