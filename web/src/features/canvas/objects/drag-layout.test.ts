import { describe, expect, it } from 'vitest';
import { dragLayout } from './editor';

// Three rows 20 high, 6 apart: tops 0, 26, 52.
const slots = [0, 26, 52].map((top) => ({ top, height: 20 }));

describe('dragging a task', () => {
  it('leaves everything in place until it passes a middle', () => {
    expect(dragLayout(slots, 0, 10)).toEqual({ index: 0, offsets: [10, 0, 0] });
  });

  it('slides the rows it passes one place back towards where it came from', () => {
    expect(dragLayout(slots, 0, 55)).toEqual({ index: 2, offsets: [55, -26, -26] });
    expect(dragLayout(slots, 2, -30)).toEqual({ index: 1, offsets: [0, 26, -30] });
  });
});
