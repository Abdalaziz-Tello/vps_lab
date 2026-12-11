// Tty for tests: scripted input lines, recorded output, simulated Ctrl+C.
import type { FullscreenApp, Key, Screen, Tty } from '../types';

export const stripAnsi = (s: string): string =>
  s.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b[()][A-Za-z0-9]/g, '');

export class ScriptedTty implements Tty {
  cols = 80;
  rows = 24;
  /** Everything written, ANSI codes included. */
  raw = '';
  /** Answers for readLine, in order; running out = Ctrl+D (null). */
  inputs: string[] = [];
  /** Prompts passed to readLine, with their mode. */
  prompts: { prompt: string; secret: boolean }[] = [];
  /** Keys fed to the next fullscreen app; the last screen drawn is kept in `screen`. */
  keys: Key[] = [];
  screen: { lines: string[]; cursor: { row: number; col: number } } | null = null;
  /** Every frame drawn by fullscreen apps (cleared by nothing; tests read it). */
  frames: string[][] = [];
  /** Simulate Ctrl+C once this many yield() calls happened in the current command. */
  ctrlCAfterYields: number | null = null;
  yields = 0;
  private intr = false;

  write(s: string): void { this.raw += s; }

  /** Like the line editor: echoes the answer (nothing for secrets) and a newline (unless echoNewline: false). */
  async readLine(prompt: string, opts: { secret?: boolean; echoNewline?: boolean } = {}): Promise<string | null> {
    this.write(prompt);
    this.prompts.push({ prompt, secret: !!opts.secret });
    const v = this.inputs.shift();
    const nl = opts.echoNewline === false ? '' : '\n';
    if (v === undefined) { this.write(nl); return null; }
    this.write((opts.secret ? '' : v) + nl);
    return v;
  }

  async runFullscreen(app: FullscreenApp): Promise<void> {
    const screen: Screen = {
      cols: this.cols,
      rows: this.rows,
      draw: (lines, cursor) => { this.screen = { lines: [...lines], cursor: { ...cursor } }; this.frames.push([...lines]); },
    };
    app.mount(screen);
    let done = false;
    void app.done.then(() => { done = true; });
    for (const k of this.keys.splice(0)) {
      if (done) break;
      app.key(k);
      await Promise.resolve();
    }
    await Promise.resolve();
    if (!done) throw new Error('ScriptedTty: fullscreen app still open after all scripted keys');
    await app.done;
  }

  /** One key from the scripted `keys` queue; running out = Ctrl+D (null). */
  async readKey(): Promise<Key | null> { return this.keys.shift() ?? null; }

  interrupted(): boolean { return this.intr; }

  async yield(): Promise<void> {
    this.yields++;
    if (this.ctrlCAfterYields !== null && this.yields >= this.ctrlCAfterYields) this.intr = true;
    await Promise.resolve();
  }

  /** Press Ctrl+C now. */
  interrupt(): void { this.intr = true; }

  /** Called by the Shell when a new top-level command starts. */
  beginCommand(): void { this.intr = false; this.yields = 0; }
}
