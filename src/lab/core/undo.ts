// Undo: a snapshot of the whole server taken just before each command typed in the login shell. Memory only, never
// saved; the page restores one command per press.
import { Machine } from './machine';
import type { Shell, TopState } from '../shell/exec';
import type { Manifest } from '../sim/repo-files';

interface Snapshot { line: string; state: string; repoFiles: Map<string, Manifest>; top: TopState }

/** Default memory budget: characters of state JSON kept across all snapshots (the newest is always kept). */
const MAX_CHARS = 24_000_000;

export class UndoStack {
  private items: Snapshot[] = [];

  constructor(private max = 10, private maxChars = MAX_CHARS) {}

  get size(): number { return this.items.length; }

  /** The command the next pop() undoes. */
  peek(): string | undefined { return this.items[this.items.length - 1]?.line; }

  /** Remember the machine as it is now, before `line` runs. */
  push(line: string, m: Machine, sh: Shell): void {
    this.items.push({ line, state: m.snapshot(), repoFiles: new Map(m.repoFiles), top: sh.saveTop() });
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    let total = this.items.reduce((n, s) => n + s.state.length, 0);
    while (this.items.length > 1 && total > this.maxChars) total -= this.items.shift()!.state.length;
  }

  /**
   * The machine from before the newest command, or null when nothing is left. `history` (the line editor's live array)
   * replaces the snapshot's, so the undone command can still be recalled. Call restoreShell on the new Shell.
   */
  pop(now: () => number, history: string[]): { line: string; m: Machine; restoreShell(sh: Shell): void } | null {
    const s = this.items.pop();
    if (!s) return null;
    const m = Machine.fromSnapshot(s.state, now);
    m.repoFiles = new Map(s.repoFiles);
    m.s.session.history = history;
    return { line: s.line, m, restoreShell: (sh) => sh.loadTop(s.top) };
  }

  clear(): void { this.items = []; }
}
