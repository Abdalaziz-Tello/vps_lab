// Where the learning card sits after the student moves it. Stored as fractions of the free space (0 = left/top edge,
// 1 = right/bottom edge), so the card stays on screen when the window is resized or the phone is rotated.
import type { KV } from './cards';

export const POS_KEY = 'lab-card-pos';
export const POS_MARGIN = 8;
/** Pixels one arrow-key press moves the card. */
export const POS_STEP = 24;

export interface CardPos { fx: number; fy: number }
export interface Box { w: number; h: number; vw: number; vh: number }

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const room = (size: number, view: number) => Math.max(0, view - size - 2 * POS_MARGIN);

/** Pixel left/top -> fractions of the free space (clamped to the screen). */
export function toFraction(left: number, top: number, b: Box): CardPos {
  const rx = room(b.w, b.vw);
  const ry = room(b.h, b.vh);
  return { fx: rx ? clamp01((left - POS_MARGIN) / rx) : 0, fy: ry ? clamp01((top - POS_MARGIN) / ry) : 0 };
}

/** Fractions -> pixel left/top, always fully on screen (when the card fits). */
export function toPixels(p: CardPos, b: Box): { left: number; top: number } {
  return {
    left: Math.round(POS_MARGIN + clamp01(p.fx) * room(b.w, b.vw)),
    top: Math.round(POS_MARGIN + clamp01(p.fy) * room(b.h, b.vh)),
  };
}

export function loadPos(kv: KV | null): CardPos | null {
  try {
    const v = JSON.parse(kv?.getItem(POS_KEY) ?? 'null');
    if (v && typeof v.fx === 'number' && typeof v.fy === 'number' && Number.isFinite(v.fx) && Number.isFinite(v.fy)) {
      return { fx: clamp01(v.fx), fy: clamp01(v.fy) };
    }
  } catch { /* broken or blocked storage: default corner */ }
  return null;
}

/** Saves the position, or forgets it (null = back to the default corner). */
export function savePos(kv: KV | null, p: CardPos | null): void {
  try { kv?.setItem(POS_KEY, p ? JSON.stringify({ fx: +p.fx.toFixed(4), fy: +p.fy.toFixed(4) }) : 'null'); } catch { /* ignore */ }
}
