// Output plumbing for the shell: sinks (terminal, pipe buffer, file, null) with the
// per-command output cap, and the control-flow signals the executor unwinds with.
import type { Tty } from '../types';
import { OUTPUT_CAP } from '../core/devices';

export const NOTE = (s: string) => `\x1b[2m[lab] ${s}\x1b[0m\n`;

/** Thrown by `exit`/`logout`: unwinds to the nearest shell boundary. */
export class ExitSignal extends Error { constructor(public code: number) { super('exit'); } }
/** The terminal output cap was hit: the rest of the top-level line is abandoned. */
export class OutputCapped extends Error { constructor() { super('output capped'); } }
/** Ctrl+C: the rest of the top-level line is abandoned. */
export class Interrupted extends Error { constructor() { super('interrupted'); } }
/** A pipe/substitution buffer is full: that stage stops (like SIGPIPE). */
export class BufferFull extends Error { constructor(public sink: BufSink) { super('buffer full'); } }

export interface Sink { write(s: string): void }
export class NullSink implements Sink { write(): void {} }
export class BufSink implements Sink {
  data = '';
  full = false;
  write(s: string): void {
    if (this.full) throw new BufferFull(this);
    const room = OUTPUT_CAP - this.data.length;
    if (s.length <= room) { this.data += s; return; }
    this.data += s.slice(0, room);
    this.full = true;
    throw new BufferFull(this);
  }
}
export class TermSink implements Sink {
  count = 0;
  capped = false;
  /** Tail of what the command printed (stdout and stderr share the terminal); the guide panel explains errors from it. */
  captured = '';
  constructor(private tty: Tty) {}
  write(s: string): void {
    if (this.capped) throw new OutputCapped();
    this.captured = (this.captured + s).slice(-8000);
    const room = OUTPUT_CAP - this.count;
    if (s.length <= room) { this.tty.write(s); this.count += s.length; return; }
    const part = s.slice(0, room);
    this.tty.write(part);
    this.count += part.length;
    this.capNow(part.endsWith('\n'));
  }
  capNow(atLineStart: boolean): never {
    this.capped = true;
    this.tty.write((atLineStart ? '' : '\n') + NOTE('output truncated'));
    throw new OutputCapped();
  }
}
/** Output redirected into a file: collected, then appended when the command ends. */
export class FileSink implements Sink {
  data = '';
  constructor(private term: TermSink) {}
  write(s: string): void {
    const room = OUTPUT_CAP - this.data.length;
    if (s.length <= room) { this.data += s; return; }
    this.data += s.slice(0, room);
    this.term.capNow(true);
  }
}

export interface Io { stdin: string | null /* null = the terminal */; out: Sink; err: Sink }
