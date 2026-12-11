// Drive a FullscreenApp with raw key chunks against a fake Screen.
import { mapKeys } from '../../src/lab/tty/keys';
import type { FullscreenApp, Screen } from '../../src/lab/types';
import { stripAnsi } from '../../src/lab/tty/scripted-tty';

export function drive<A extends FullscreenApp>(app: A, size: { cols?: number; rows?: number } = {}) {
  const frames: { lines: string[]; cursor: { row: number; col: number } }[] = [];
  const screen: Screen = {
    cols: size.cols ?? 80, rows: size.rows ?? 24,
    draw: (lines, cursor) => { frames.push({ lines: [...lines], cursor: { ...cursor } }); },
  };
  app.mount(screen);
  let done = false;
  void app.done.then(() => { done = true; });
  /** Each chunk is parsed like one terminal read; a lone '\x1b' is Escape. */
  const press = async (...chunks: string[]) => {
    for (const c of chunks) for (const k of mapKeys(c)) app.key(k);
    await Promise.resolve();
    await Promise.resolve();
  };
  const last = () => frames[frames.length - 1];
  const text = () => last().lines.map(stripAnsi);
  return { screen, frames, press, last, text, isDone: () => done, app };
}
