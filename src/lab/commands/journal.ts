// The systemd journal: per-unit lines in m.s.journal, rendering and the `journalctl -x` explanations.
import type { Ctx, JournalEntry, ServiceState } from '../types';
import type { Machine } from '../core/machine';
import { groupNameOf } from '../core/users';
import { hostnameOf, strftime } from './system';
import { sshPort } from '../sim/sshd';

let seqCounter = 0;
export const ID: Record<string, string> = { nginx: 'nginx', ssh: 'sshd' };
const jobId = (at: number): number => 1000 + Math.floor(at / 1000) % 9000;

/** Append a journal line for `unit` (`nginx.service`). `id` is the syslog identifier, e.g. `systemd[1]` or `nginx[1236]`. */
export function journalAdd(m: Machine, unit: string, id: string, msg: string, x?: JournalEntry['x']): void {
  const j = (m.s.journal ??= {});
  const a = (j[unit] ??= []);
  a.push({ at: m.now(), id, msg, x, seq: ++seqCounter });
  if (a.length > 200) a.splice(0, a.length - 200);
}
export const SD = 'systemd[1]';

/** Stored lines for a unit, or the start lines systemd would have logged for a unit that is already running. */
export function entriesFor(m: Machine, unit: string, desc: string, s: ServiceState | undefined): JournalEntry[] {
  const stored = m.s.journal?.[unit];
  if (stored?.length) return stored;
  if (!s?.active || s.startedAt === null) return [];
  const key = unit.endsWith('.service') ? unit.slice(0, -8) : unit;
  const out: JournalEntry[] = [{ at: s.startedAt, id: SD, msg: `Starting ${unit} - ${desc}...`, x: 'starting' }];
  if (key === 'ssh') out.push({ at: s.startedAt, id: 'sshd[612]', msg: `Server listening on 0.0.0.0 port ${sshPort(m)}.` }, { at: s.startedAt, id: 'sshd[612]', msg: `Server listening on :: port ${sshPort(m)}.` });
  out.push({ at: s.startedAt, id: SD, msg: `Started ${unit} - ${desc}.`, x: 'started' });
  return out;
}

const EXPLAIN: Record<NonNullable<JournalEntry['x']>, (unit: string, job: number) => string[]> = {
  starting: (u, j) => [`Subject: A start job for unit ${u} has begun execution`, 'Defined-By: systemd', 'Support: http://www.ubuntu.com/support', '', `A start job for unit ${u} has begun execution.`, '', `The job identifier is ${j}.`],
  started: (u, j) => [`Subject: A start job for unit ${u} has finished successfully`, 'Defined-By: systemd', 'Support: http://www.ubuntu.com/support', '', `A start job for unit ${u} has finished successfully.`, '', `The job identifier is ${j}.`],
  'start-failed': (u, j) => [`Subject: A start job for unit ${u} has failed`, 'Defined-By: systemd', 'Support: http://www.ubuntu.com/support', '', `A start job for unit ${u} has failed.`, '', `The job identifier is ${j} and the job result is failed.`],
  'unit-failed': (u) => ['Subject: Unit failed', 'Defined-By: systemd', 'Support: http://www.ubuntu.com/support', '', `The unit ${u} has entered the 'failed' state with result 'exit-code'.`],
  stopping: (u, j) => [`Subject: A stop job for unit ${u} has begun execution`, 'Defined-By: systemd', 'Support: http://www.ubuntu.com/support', '', `A stop job for unit ${u} has begun execution.`, '', `The job identifier is ${j}.`],
  stopped: (u, j) => [`Subject: A stop job for unit ${u} has finished`, 'Defined-By: systemd', 'Support: http://www.ubuntu.com/support', '', `A stop job for unit ${u} has finished.`, '', `The job identifier is ${j} and the job result is done.`],
};

export function renderEntry(m: Machine, e: JournalEntry, unit: string, explain: boolean): string {
  let s = `${strftime('%b %e %H:%M:%S', e.at)} ${hostnameOf(m)} ${e.id}: ${e.msg}\n`;
  if (explain && e.x) s += EXPLAIN[e.x](unit, jobId(e.at)).map((l) => (l ? `░░ ${l}` : '░░ ')).join('\n') + '\n';
  return s;
}

export const canReadJournal = (ctx: Ctx): boolean => {
  if (ctx.cred.uid === 0) return true;
  return ctx.cred.groups.some((g) => { const n = groupNameOf(ctx.m.fs, g); return n === 'adm' || n === 'systemd-journal'; });
};
