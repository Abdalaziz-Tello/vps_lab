// Read one command, asking for continuation lines (`> `) while the parser says it is incomplete.
import { parse, Incomplete, ParseError } from '../shell/parser';
import { openQuote } from './line-editor';

export interface ReadCommandOptions {
  cont?: string;
  /** True if the last read ended with Ctrl+D (not Ctrl+C). */
  eof?: () => boolean;
  /** Where to print the "unexpected EOF" message when Ctrl+D ends a continuation. */
  write?: (s: string) => void;
  /** Prefix a shell error detail the way bash does (`-bash: ...`). */
  fmt?: (detail: string) => string;
}

/**
 * A here-document (`cmd << EOF`) keeps reading `> ` lines until its delimiter line, so a pasted block becomes one command.
 * Returns the command text; null for Ctrl+C or Ctrl+D at the main prompt. Ctrl+C in a continuation abandons the
 * command (null); Ctrl+D there prints bash's unexpected-EOF error and returns '' (back to the prompt).
 */
export async function readCommand(
  read: (prompt: string) => Promise<string | null>,
  prompt: string,
  o: ReadCommandOptions = {},
): Promise<string | null> {
  let text = await read(prompt);
  if (text === null) return null;
  for (;;) {
    let heredoc: string | undefined;
    try { parse(text); return text; } catch (e) {
      if (e instanceof ParseError) return text; // let the shell report the syntax error
      if (!(e instanceof Incomplete)) throw e;
      heredoc = e.heredoc;
    }
    const more = await read(o.cont ?? '> ');
    if (heredoc !== undefined && more !== null) { text += '\n' + more; continue; } // body lines stay as typed
    if (more === null) {
      if (!o.eof?.()) return null;
      if (heredoc !== undefined) {
        // bash ends the here-document at end-of-file with a warning and still runs the command.
        const detail = `warning: here-document at line 1 delimited by end-of-file (wanted \`${heredoc}')`;
        o.write?.((o.fmt ? o.fmt(detail) : detail) + '\n');
        text += '\n' + heredoc;
        continue;
      }
      const q = openQuote(text);
      const detail = q ? `unexpected EOF while looking for matching \`${q}'` : 'syntax error: unexpected end of file';
      o.write?.((o.fmt ? o.fmt(detail) : detail) + '\n');
      return '';
    }
    text = text.endsWith('\\') && !text.endsWith('\\\\') ? text.slice(0, -1) + more : text + '\n' + more;
  }
}
