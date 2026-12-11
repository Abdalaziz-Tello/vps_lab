// The lab() test helper: a fresh Machine, a Shell and a ScriptedTty, plus run(line, inputs).
import '../../src/lab/commands';
import { Machine } from '../../src/lab/core/machine';
import { addUser, getUser } from '../../src/lab/core/users';
import { Shell } from '../../src/lab/shell/exec';
import { ScriptedTty, stripAnsi } from '../../src/lab/tty/scripted-tty';

/** 2026-11-30 10:00:00 UTC */
export const LAB_START = Date.UTC(2026, 10, 30, 10, 0, 0);

export interface RunOpts { ctrlCAfterYields?: number }

/** `load`: a saved state to continue from (as a page reload would), instead of a fresh server. */
export async function lab(o: { user?: string; load?: string; at?: number } = {}) {
  const clock = { t: o.at ?? LAB_START };
  const now = () => clock.t;
  const m = o.load !== undefined ? Machine.load(o.load, now) : Machine.fresh(now);
  const user = o.user ?? 'root';
  if (o.load === undefined && user !== 'root') {
    const pw = getUser(m.fs, user) ?? addUser(m.fs, { name: user, createHome: true, shell: '/bin/bash' });
    m.s.session.stack = [{ user, cwd: pw.home, login: true }];
  }
  const tty = new ScriptedTty();
  const log: { line: string; exit: number; secrets: string[]; who?: { user: string; cwd: string } }[] = [];
  const sh = new Shell(m, tty, {
    onCommand: (line, exit, secrets) => { log.push({ line, exit, secrets }); },
    onRepl: (line, secrets, who) => { log.push({ line, exit: 0, secrets, who }); },
    delay: async (ms) => { clock.t += ms; },
  });
  /** Run one command line; `inputs` answer its prompts in order (leftovers are dropped). */
  async function run(line: string, inputs: string[] = [], ro: RunOpts = {}): Promise<{ out: string; exit: number }> {
    tty.inputs.push(...inputs);
    tty.ctrlCAfterYields = ro.ctrlCAfterYields ?? null;
    const start = tty.raw.length;
    const exit = await sh.runLine(line);
    tty.inputs.length = 0;
    tty.ctrlCAfterYields = null;
    return { out: stripAnsi(tty.raw.slice(start)), exit };
  }
  /** Move the machine clock forward (sudo timestamps, uptime…). */
  const advance = (ms: number) => { clock.t += ms; };
  return { m, sh, tty, run, log, advance };
}
