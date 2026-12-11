// Guide steps and their evaluation. A step is judged from the simulated server's state, never from the commands typed.
import type { Machine } from '../core/machine';

export type Bi = { en: string; ar: string };

export type Step = {
  id: string; // 's1.update'
  stage: 1;
  optional?: boolean;
  title: Bi;
  body: Bi;
  /** What this step does on the server, concretely (2–3 short sentences). */
  what: Bi;
  /** Why a real server needs it: the real-world risk or benefit (2–3 short sentences). */
  why: Bi;
  hints: string[]; // commands shown as examples
  /** A one-line explanation of each hint, keyed by the hint exactly as written in `hints` (every hint has one). */
  hintNotes: Record<string, Bi>;
  check(m: Machine): { pass: boolean; reason?: Bi };
  /** Still true? When a ticked step's sticky check turns false the panel shows a warning (the tick stays). */
  sticky?: (m: Machine) => boolean;
};

export interface Evaluation { current: Step | null; done: string[]; warnings: string[] }

/** Tick newly passing steps in `m.s.progress` (never untick) and report the first undone step and sticky warnings. */
export function evaluate(m: Machine, steps: Step[]): Evaluation {
  // checks read the server's own files, even while a container shell has swapped `m.fs`
  const inside = m.fs;
  m.fs = m.hostFs;
  try { return evaluateOn(m, steps); } finally { m.fs = inside; }
}

function evaluateOn(m: Machine, steps: Step[]): Evaluation {
  const progress = m.s.progress;
  const done: string[] = [];
  const warnings: string[] = [];
  let current: Step | null = null;
  for (const s of steps) {
    if (progress[s.id] === undefined) {
      let pass = false;
      try { pass = s.check(m).pass; } catch { pass = false; }
      if (pass) progress[s.id] = m.now();
    }
    if (progress[s.id] !== undefined) {
      done.push(s.id);
      let still = true;
      try { still = s.sticky ? s.sticky(m) : true; } catch { still = true; }
      if (!still) warnings.push(s.id);
    } else if (!current && !s.optional) current = s;
  }
  return { current, done, warnings };
}
