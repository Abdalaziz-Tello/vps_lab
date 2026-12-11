// Command-line flag parsing that tells apart: simulated flags, real-but-unsimulated flags
// (a `[lab]` note, no effect) and flags the real command doesn't have (its real error text).

export interface FlagSpec {
  cmd: string;
  /** Short flags this lab simulates, e.g. 'laRh1'. */
  known: string;
  /** Every short flag the real command accepts. */
  real: string;
  /** Simulated long flags, without the leading `--`. */
  long?: string[];
  /** Simulated long flags that take a value: `--lines 5` or `--lines=5`. */
  longWithValue?: string[];
  /** Simulated long flags with an optional `=value` (`--color`, `--color=never`). */
  longOptional?: string[];
  /** Real but unsimulated long flags, without the leading `--`. */
  realLong?: string[];
  /** Short flags that take a value (`-n 5`, `-n5`); they count as simulated. */
  withValue?: string;
  /** Real short flags that take a value but aren't simulated: the value is consumed and a note printed. */
  realWithValue?: string;
  /** Real error text for a flag the command doesn't have: `'y'` for `-y`, `'--foo'` for `--foo`. */
  invalid: (flag: string) => string;
}

export interface ParsedFlags {
  /** Short flags by letter, long flags by name (no dashes). */
  flags: Set<string>;
  /** Values of value-taking flags and of `--long=value`. */
  values: Record<string, string>;
  args: string[];
  /** Set when parsing failed; print it to stderr and exit (2 for GNU coreutils). */
  error?: string;
  /** Bare note texts for `ctx.note()` (which adds the `[lab] ` prefix). */
  notes: string[];
}

/** GNU getopt error texts: `ls: invalid option -- 'y'` / `ls: unrecognized option '--foo'` + the `Try` line. */
export function gnuInvalid(cmd: string): (flag: string) => string {
  return (flag) => {
    const first = flag.startsWith('--') ? `${cmd}: unrecognized option '${flag}'` : `${cmd}: invalid option -- '${flag}'`;
    return `${first}\nTry '${cmd} --help' for more information.`;
  };
}

export function parseFlags(argv: string[], spec: FlagSpec): ParsedFlags {
  const r: ParsedFlags = { flags: new Set(), values: {}, args: [], notes: [] };
  const withValue = spec.withValue ?? '';
  const noted = new Set<string>();
  const note = (f: string) => {
    if (!noted.has(f)) { noted.add(f); r.notes.push(`option ${f} is not simulated in this lab`); }
  };
  const fail = (msg: string) => { r.error = msg; return r; };
  /** `cmd: <msg>` plus the command's own `Try ...` line(s). */
  const gnuError = (msg: string) => [`${spec.cmd}: ${msg}`, ...spec.invalid('-').split('\n').slice(1)].join('\n');
  const all = [...(spec.long ?? []), ...(spec.longWithValue ?? []), ...(spec.longOptional ?? []), ...(spec.realLong ?? [])];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { r.args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const typed = eq < 0 ? a.slice(2) : a.slice(2, eq);
      const val = eq < 0 ? undefined : a.slice(eq + 1);
      const name = matchLong(typed, all);
      if (Array.isArray(name)) {
        const poss = name.map((n) => `'--${n}'`).join(' ');
        return fail(gnuError(`option '--${typed}' is ambiguous; possibilities: ${poss}`));
      }
      if (name === null) return fail(spec.invalid(`--${typed}`));
      if (spec.realLong?.includes(name)) { note(`--${name}`); continue; }
      if (spec.longWithValue?.includes(name)) {
        const v = val ?? argv[++i];
        if (v === undefined) return fail(gnuError(`option '--${name}' requires an argument`));
        r.flags.add(name);
        r.values[name] = v;
        continue;
      }
      if (val !== undefined && !spec.longOptional?.includes(name)) {
        return fail(gnuError(`option '--${name}' doesn't allow an argument`));
      }
      r.flags.add(name);
      if (val !== undefined) r.values[name] = val;
      continue;
    }
    if (a.length < 2 || a[0] !== '-') { r.args.push(a); continue; }
    for (let k = 1; k < a.length; k++) {
      const c = a[k];
      if (spec.realWithValue?.includes(c)) {
        if (!a.slice(k + 1)) i++;
        note(`-${c}`);
        break;
      }
      if (withValue.includes(c)) {
        const rest = a.slice(k + 1);
        let v: string | undefined = rest;
        if (!rest) v = argv[++i];
        if (v === undefined) {
          return fail(gnuError(`option requires an argument -- '${c}'`));
        }
        r.flags.add(c);
        r.values[c] = v;
        break;
      }
      if (spec.known.includes(c)) r.flags.add(c);
      else if (spec.real.includes(c)) note(`-${c}`);
      else return fail(spec.invalid(c));
    }
  }
  return r;
}

/** Exact name, else the unique name it abbreviates; a list when ambiguous; null when unknown. */
function matchLong(typed: string, names: string[]): string | string[] | null {
  if (names.includes(typed)) return typed;
  const hits = [...new Set(names.filter((n) => typed !== '' && n.startsWith(typed)))];
  if (hits.length === 1) return hits[0];
  return hits.length ? hits : null;
}
