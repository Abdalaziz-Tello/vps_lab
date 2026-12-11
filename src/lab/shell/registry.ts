// Command table: name → { fn, pkg, path }. Command modules call register() at import time.
import type { CommandFn, Ctx } from '../types';
import type { Machine } from '../core/machine';

export interface CommandEntry { name: string; fn: CommandFn; pkg?: string; path: string; stub?: boolean }

const table = new Map<string, CommandEntry>();

/**
 * Lab script handlers: a script whose text has a line `# lab:<name> [args]` (e.g. the NodeSource setup
 * script curl downloads) runs the registered handler instead of its shell text, however it is started
 * (`curl … | bash -`, `sudo bash file`, `./file`). ctx.argv = [script name, ...positional args].
 */
export type LabScriptFn = (ctx: Ctx, args: string[]) => Promise<number>;
const labScripts = new Map<string, LabScriptFn>();
export function registerLabScript(name: string, fn: LabScriptFn): void { labScripts.set(name, fn); }
/** The handler a script text asks for, if any. */
export function labScriptOf(text: string): { fn: LabScriptFn; args: string[] } | null {
  const m = /^# lab:([\w.-]+)[ \t]*(.*)$/m.exec(text);
  const fn = m ? labScripts.get(m[1]) : undefined;
  return m && fn ? { fn, args: m[2].split(/\s+/).filter(Boolean) } : null;
}

/** First bytes of every placeholder binary; the rest of the line names the command. */
export const BIN_MARKER = '\x7fELF lab:';

/** `stub: true` marks a placeholder: it never replaces a real command, and a real one replaces it. */
export function register(name: string, fn: CommandFn, o: { pkg?: string; path?: string; stub?: boolean } = {}): void {
  if (o.stub && table.has(name)) return;
  table.set(name, { name, fn, pkg: o.pkg, path: o.path ?? `/usr/bin/${name}`, stub: o.stub });
}

/** Extra availability rules: e.g. docker-ce provides what `docker.io` ships. */
const availability: ((m: Machine, pkg: string) => boolean)[] = [];
export function addAvailability(fn: (m: Machine, pkg: string) => boolean): void { availability.push(fn); }

/** Lets the package catalog say which install lines the not-installed hint shows (e.g. `nginx` → nginx-core). */
let hintProvider: ((cmd: string, pkg: string) => string[] | null) | null = null;
export function setHintProvider(fn: (cmd: string, pkg: string) => string[] | null): void { hintProvider = fn; }

/** A command is available when its package is installed (the base system is installed by Machine.fresh). */
export function pkgAvailable(m: Machine, pkg: string | undefined): boolean {
  return !pkg || pkg in m.s.packages || availability.some((f) => f(m, pkg));
}

export function lookup(m: Machine, name: string): { fn: CommandFn; path: string } | { missingPkg: string } | null {
  const e = table.get(name);
  if (!e) return null;
  if (pkgAvailable(m, e.pkg)) return { fn: e.fn, path: e.path };
  // `npm install -g` / `pip install` programs exist only as the files npm or pip creates: not installed = plain command-not-found
  if (e.pkg?.startsWith('npm-global:') || e.pkg?.startsWith('pip:')) return null;
  return { missingPkg: e.pkg! };
}

export function getEntry(name: string): CommandEntry | undefined {
  return table.get(name);
}

/** All registered command names (for Tab completion). */
export function commandNames(): string[] {
  return [...table.keys()].sort();
}

/** Commands shipped by `pkg`; `''` gives the commands registered without a package. */
export function binsFor(pkg: string): { name: string; path: string }[] {
  const out: { name: string; path: string }[] = [];
  for (const e of table.values()) if ((e.pkg ?? '') === pkg) out.push({ name: e.name, path: e.path });
  return out;
}

/** Ubuntu's command-not-found text for a known command from a package that isn't installed. */
export function notInstalledHint(cmd: string, pkg: string, root: boolean): string {
  const lines = hintProvider?.(cmd, pkg) ?? [`apt install ${pkg}`];
  return `Command '${cmd}' not found, but can be installed with:\n\n${lines.map((l) => (root ? '' : 'sudo ') + l).join('\n')}\n\n`;
}
