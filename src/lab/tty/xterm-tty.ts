// Tty over xterm.js: line editor for prompts, key routing for fullscreen apps (alternate screen).
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type { FullscreenApp, Key, Screen, Tty } from '../types';
import { LineEditor } from './line-editor';
import { mapKeys, stripPasteMarkers } from './keys';

export class XtermTty implements Tty {
  readonly editor: LineEditor;
  private intr = false;
  private app: FullscreenApp | null = null;
  private screen: Screen | null = null;
  private keyWaiter: ((k: Key | null) => void) | null = null;
  private secretCbs: ((prompt: string) => void)[] = [];

  constructor(
    private term: Terminal,
    private fit: FitAddon | null,
    o: { history: string[]; complete(line: string, cursor: number): Promise<string[]> },
  ) {
    this.editor = new LineEditor((s) => term.write(s), {
      ...o,
      cols: () => term.cols,
      onInterrupt: () => { this.intr = true; },
    });
    term.onData((d) => this.onData(d));
    term.onResize(() => {
      if (this.screen) { this.screen.cols = term.cols; this.screen.rows = term.rows; this.app?.resize?.(); }
    });
  }

  get cols(): number { return this.term.cols; }
  get rows(): number { return this.term.rows; }

  /** Terminal output needs CRLF; commands write plain `\n`. */
  write(s: string): void { this.term.write(s.replace(/\r?\n/g, '\r\n')); }

  readLine(prompt: string, opts: { secret?: boolean; echoNewline?: boolean } = {}): Promise<string | null> {
    // Prompts from commands (read, Y/n, passwords): no history, no completion.
    if (opts.secret) for (const cb of this.secretCbs) cb(prompt);
    return this.editor.read(prompt, !!opts.secret, opts.echoNewline !== false, true);
  }

  /** Called as a password prompt (no echo) appears, with its text: the page explains why nothing shows. */
  onSecretPrompt(cb: (prompt: string) => void): void { this.secretCbs.push(cb); }

  /** Next key press without echo, for pagers that print into the normal scrollback (`more`). */
  readKey(): Promise<Key | null> {
    return new Promise((resolve) => { this.keyWaiter = resolve; });
  }

  interrupted(): boolean { return this.intr; }

  /** Called by the Shell at the start of each top-level command. */
  beginCommand(): void { this.intr = false; }

  yield(): Promise<void> {
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
      ch.port2.postMessage(0);
    });
  }

  /** Re-fit to the container (call on window resize). */
  refit(): void { this.fit?.fit(); }

  async runFullscreen(app: FullscreenApp): Promise<void> {
    const { term } = this;
    const screen: Screen = {
      cols: term.cols,
      rows: term.rows,
      draw: (lines, cursor) => {
        let s = '\x1b[?25l';
        for (let i = 0; i < screen.rows; i++) s += `\x1b[${i + 1};1H${lines[i] ?? ''}\x1b[K`;
        s += `\x1b[${cursor.row + 1};${cursor.col + 1}H\x1b[?25h`;
        term.write(s);
      },
    };
    term.write('\x1b[?1049h\x1b[2J\x1b[H');
    this.app = app;
    this.screen = screen;
    try {
      app.mount(screen);
      await app.done;
    } finally {
      this.app = null;
      this.screen = null;
      term.write('\x1b[?1049l');
    }
  }

  private onData(d: string): void {
    if (this.keyWaiter) {
      const k = mapKeys(stripPasteMarkers(d).text)[0];
      const w = this.keyWaiter;
      this.keyWaiter = null;
      if (k && k.ctrl && (k.key === 'c' || k.key === 'd')) { if (k.key === 'c') this.intr = true; w(null); } else if (k) w(k); else this.keyWaiter = w;
      return;
    }
    if (this.app) {
      for (const k of mapKeys(stripPasteMarkers(d).text)) this.app.key(k);
      return;
    }
    this.editor.feed(d);
  }
}
