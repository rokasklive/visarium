import { describe, expect, it } from 'vitest';
import { fitTextWidth } from './text-fit';

describe('fitTextWidth', () => {
  it('leaves a card that already fits alone', () => {
    expect(fitTextWidth(320, 300)).toEqual({ width: 320, height: 300 });
  });

  it('widens to the narrowest width that fits', () => {
    // 600 tall at 320: 560 of text × 320 = 179,200; at 400 that is 448 + 40 = 488 ≤ 500.
    expect(fitTextWidth(320, 600)).toEqual({ width: 400, height: 488 });
  });

  it('stops at the cap and lets the rest grow tall', () => {
    const r = fitTextWidth(320, 4000);
    expect(r.width).toBe(640);
    expect(r.height).toBe(((4000 - 40) * 320) / 640 + 40);
  });

  it('never narrows a card made wider than the cap', () => {
    expect(fitTextWidth(800, 4000).width).toBe(800);
  });
});
