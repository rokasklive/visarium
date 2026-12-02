import { describe, expect, it } from 'vitest';
import { alignSelection, distributeSelection, snapBox, zStep, zToEdge } from './arrange';
import { CanvasDocument } from './document';
import { asCanvasId, asItemId, type ItemId, newGroupId } from './ids';
import type { CanvasOperationBody } from './operations';

function board(specs: readonly [string, number, number, number, number?][]) {
  const doc = new CanvasDocument(asCanvasId('arrange'));
  for (const [name, x, y, z, width = 100] of specs) {
    doc.apply({
      type: 'item.create',
      itemId: asItemId(name),
      transform: { x, y, width, height: 100, rotation: 0 },
      z,
      content: { kind: 'note', source: name },
    });
  }
  return doc;
}
const id = (n: string) => asItemId(n);
const apply = (doc: CanvasDocument, bodies: readonly CanvasOperationBody[]) => {
  for (const b of bodies) doc.apply(b);
};
const order = (doc: CanvasDocument) =>
  [...doc.items()].sort((a, b) => a.z - b.z).map((i) => i.id as string);

describe('stacking (canvas/arrange)', () => {
  it('steps one past the nearest overlapping item, and no further', () => {
    const doc = board([
      ['a', 0, 0, 1],
      ['b', 10, 10, 2],
      ['c', 20, 20, 3],
    ]);
    apply(doc, zStep(doc, [id('a')], 'forward'));
    expect(order(doc)).toEqual(['b', 'a', 'c']);
    apply(doc, zStep(doc, [id('a')], 'backward'));
    expect(order(doc)).toEqual(['a', 'b', 'c']);
  });

  it('skips items that do not overlap', () => {
    const doc = board([
      ['a', 0, 0, 1],
      ['far', 5000, 0, 2],
      ['b', 10, 10, 3],
    ]);
    apply(doc, zStep(doc, [id('a')], 'forward'));
    expect(order(doc)).toEqual(['far', 'b', 'a']);
  });

  it('does nothing when nothing overlapping is in the way', () => {
    const doc = board([
      ['a', 0, 0, 2],
      ['b', 10, 10, 1],
    ]);
    expect(zStep(doc, [id('a')], 'forward')).toEqual([]);
  });

  it('moves a pair to the front keeping their order', () => {
    const doc = board([
      ['y', 0, 0, 1],
      ['x', 0, 0, 2],
      ['o', 0, 0, 3],
    ]);
    apply(doc, zToEdge(doc, [id('x'), id('y')], 'front'));
    expect(order(doc)).toEqual(['o', 'y', 'x']);
    apply(doc, zToEdge(doc, [id('x'), id('y')], 'back'));
    expect(order(doc)).toEqual(['y', 'x', 'o']);
  });
});

describe('align and distribute', () => {
  it('aligns tops to the highest', () => {
    const doc = board([
      ['a', 0, 0, 1],
      ['b', 200, 50, 2],
      ['c', 400, -30, 3],
    ]);
    apply(doc, alignSelection(doc, [id('a'), id('b'), id('c')], 'top'));
    for (const n of ['a', 'b', 'c']) expect(doc.item(id(n))?.transform.y).toBe(-30);
  });

  it('moves a whole group as one unit', () => {
    const doc = board([
      ['g1', 100, 0, 1],
      ['g2', 300, 0, 2],
      ['n', 0, 200, 3],
    ]);
    doc.apply({ type: 'group.create', groupId: newGroupId(), memberIds: [id('g1'), id('g2')] });
    apply(doc, alignSelection(doc, [id('g1'), id('g2'), id('n')], 'left'));
    expect(doc.item(id('g1'))?.transform.x).toBe(0);
    expect(doc.item(id('g2'))?.transform.x).toBe(200);
    expect(doc.item(id('n'))?.transform.x).toBe(0);
  });

  it('distributes with equal gaps and the ends kept', () => {
    const doc = board([
      ['a', 0, 0, 1],
      ['b', 130, 0, 2],
      ['c', 200, 0, 3],
      ['d', 600, 0, 4],
    ]);
    apply(doc, distributeSelection(doc, ['a', 'b', 'c', 'd'].map(id) as ItemId[], 'x'));
    const xs = ['a', 'b', 'c', 'd'].map((n) => doc.item(id(n))?.transform.x);
    expect(xs).toEqual([0, 200, 400, 600]);
  });

  it('needs two to align and three to distribute', () => {
    const doc = board([
      ['a', 0, 0, 1],
      ['b', 50, 70, 2],
    ]);
    expect(alignSelection(doc, [id('a')], 'top')).toEqual([]);
    expect(distributeSelection(doc, [id('a'), id('b')], 'x')).toEqual([]);
  });
});

describe('snapBox', () => {
  const box = (minX: number, minY: number, w = 100, h = 100) => ({
    minX,
    minY,
    maxX: minX + w,
    maxY: minY + h,
  });

  it('snaps a near edge exactly and draws a guide', () => {
    const snap = snapBox(box(204, 300), [box(200, 0)], 6);
    expect(snap.dx).toBe(-4);
    expect(snap.dy).toBe(0);
    expect(snap.guides).toEqual([{ axis: 'x', at: 200, from: 0, to: 400 }]);
  });

  it('leaves a far box alone', () => {
    expect(snapBox(box(220, 300), [box(200, 0)], 6)).toEqual({ dx: 0, dy: 0, guides: [] });
  });
});
