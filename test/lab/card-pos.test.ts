// The learning card can be moved; its place is kept as fractions so it stays on screen.
import { describe, it, expect } from 'vitest';
import { POS_KEY, POS_MARGIN, loadPos, savePos, toFraction, toPixels } from '../../src/lab/guide/card-pos';
import type { KV } from '../../src/lab/guide/cards';

const mem = (): KV & { data: Record<string, string> } => {
  const data: Record<string, string> = {};
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => { data[k] = v; } };
};
const box = { w: 380, h: 300, vw: 1200, vh: 800 };

describe('card position', () => {
  it('round-trips pixels through fractions', () => {
    const p = toFraction(400, 200, box);
    expect(toPixels(p, box)).toEqual({ left: 400, top: 200 });
  });
  it('clamps a drag past the edges onto the screen', () => {
    expect(toPixels(toFraction(-500, -500, box), box)).toEqual({ left: POS_MARGIN, top: POS_MARGIN });
    expect(toPixels(toFraction(5000, 5000, box), box)).toEqual({ left: 1200 - 380 - POS_MARGIN, top: 800 - 300 - POS_MARGIN });
  });
  it('stays on screen after the window gets smaller (phone rotated)', () => {
    const p = toFraction(1200 - 380 - POS_MARGIN, 800 - 300 - POS_MARGIN, box); // bottom-right
    const small = { w: 300, h: 250, vw: 400, vh: 700 };
    const { left, top } = toPixels(p, small);
    expect(left + small.w).toBeLessThanOrEqual(small.vw - POS_MARGIN);
    expect(top + small.h).toBeLessThanOrEqual(small.vh - POS_MARGIN);
  });
  it('a card wider than the screen sits at the margin', () => {
    expect(toPixels({ fx: 1, fy: 1 }, { w: 500, h: 900, vw: 400, vh: 700 })).toEqual({ left: POS_MARGIN, top: POS_MARGIN });
  });
  it('saves, loads, resets, and ignores broken data', () => {
    const s = mem();
    expect(loadPos(s)).toBeNull();
    savePos(s, { fx: 0.25, fy: 0.75 });
    expect(loadPos(s)).toEqual({ fx: 0.25, fy: 0.75 });
    savePos(s, null);
    expect(loadPos(s)).toBeNull();
    s.data[POS_KEY] = '{oops';
    expect(loadPos(s)).toBeNull();
    s.data[POS_KEY] = '{"fx":"a","fy":1}';
    expect(loadPos(s)).toBeNull();
    s.data[POS_KEY] = '{"fx":7,"fy":-2}';
    expect(loadPos(s)).toEqual({ fx: 1, fy: 0 });
    expect(loadPos(null)).toBeNull();
    const throwing: KV = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(loadPos(throwing)).toBeNull();
    expect(() => savePos(throwing, { fx: 0, fy: 0 })).not.toThrow();
  });
});
