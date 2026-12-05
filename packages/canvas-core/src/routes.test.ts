import { describe, expect, it } from 'vitest';
import type { Rect, Vec2 } from './geometry';
import {
  curveOf,
  polylineMiddle,
  ports,
  ROUTE_MARGIN,
  resample,
  routeAll,
  routeOne,
  sampleCurve,
  segmentHits,
  spreadPorts,
} from './routes';
import fixtures from './routes.fixtures.json';

const box = (x: number, y: number, w = 120, h = 80): Rect => ({
  minX: x,
  minY: y,
  maxX: x + w,
  maxY: y + h,
});
const hitsAny = (pts: readonly Vec2[], r: Rect) =>
  pts.some((p, k) => k > 0 && segmentHits(pts[k - 1] as Vec2, p, r));

describe('ports', () => {
  it('leaves and enters the facing sides, level across an overlap', () => {
    const p = ports(box(0, 0), box(300, 20));
    expect(p.from).toEqual({ at: { x: 120, y: 50 }, normal: { x: 1, y: 0 } });
    expect(p.to).toEqual({ at: { x: 300, y: 50 }, normal: { x: -1, y: 0 } });
  });

  it('uses each side’s middle when the boxes do not overlap across', () => {
    const p = ports(box(0, 0), box(400, 300));
    expect(p.from.at).toEqual({ x: 120, y: 40 });
    expect(p.to.at).toEqual({ x: 400, y: 340 });
  });
});

describe('routeOne', () => {
  it('is one straight shot when nothing is in the way', () => {
    const a = box(0, 0);
    const b = box(400, 0);
    const r = routeOne(a, b, [a, b]);
    expect(r.cells).toEqual([]);
    expect(r.points).toHaveLength(2);
    expect(r.length).toBe(280);
  });

  it('goes around a card in the way instead of through it', () => {
    const a = box(0, 0);
    const b = box(600, 0);
    const wall = box(260, -20, 120, 120);
    const r = routeOne(a, b, [a, b, wall]);
    expect(r.cells.length).toBeGreaterThan(0);
    expect(r.crossed).toEqual([]);
    expect(hitsAny(r.points, wall)).toBe(false);
  });

  it('cuts across one card when going around is absurd', () => {
    const a = box(0, 0);
    const b = box(600, 0);
    // A wall far taller than the gap is wide: going around costs far more.
    const wall = box(280, -3000, 60, 6080);
    const r = routeOne(a, b, [a, b, wall]);
    expect(r.crossed).toEqual([2]);
  });

  it('is the same route every time', () => {
    const a = box(0, 0);
    const b = box(600, 200);
    const obstacles = [a, b, box(260, 40), box(300, 220)];
    expect(routeOne(a, b, obstacles)).toEqual(routeOne(a, b, obstacles));
  });
});

describe('many links', () => {
  it('orders ports along a shared side so they do not cross there', () => {
    const app = box(400, 200, 160, 160);
    const placed = spreadPorts([
      { id: 'low', fromItem: 'n2', toItem: 'a', from: box(0, 500), to: app },
      { id: 'high', fromItem: 'n1', toItem: 'a', from: box(0, 0), to: app },
    ]);
    const high = placed.get('high')?.to.at.y as number;
    const low = placed.get('low')?.to.at.y as number;
    expect(high).toBeLessThan(low);
  });

  it('puts unrelated links through one gap in separate lanes', () => {
    // Two tall walls with one gap: both links must use it.
    const top = box(300, -1000, 120, 980);
    const bottom = box(300, 40, 120, 980);
    const reqs = [
      { id: 'l1', fromItem: 'a', toItem: 'b', from: box(0, -150), to: box(700, -160) },
      { id: 'l2', fromItem: 'c', toItem: 'd', from: box(0, 110), to: box(700, 120) },
    ];
    const obstacles = [top, bottom, ...reqs.flatMap((r) => [r.from, r.to])];
    const { routes, coarse } = routeAll(reqs, obstacles);
    const shared = (coarse.get('l1')?.cells ?? []).filter((c) =>
      coarse.get('l2')?.cells.includes(c),
    );
    expect(shared.length).toBeGreaterThan(0);
    const lanes = (id: string) => routes.get(id)?.lanes ?? [];
    expect(lanes('l1').some((l) => l !== 0) && lanes('l2').some((l) => l !== 0)).toBe(true);
  });

  it('gathers links leaving one item before they part', () => {
    // A wall reaching far down: all three go over its top together.
    const src = box(0, 100);
    const wall = box(200, 40, 80, 1000);
    const reqs = ['t1', 't2', 't3'].map((t, k) => ({
      id: t,
      fromItem: 'src',
      toItem: t,
      from: src,
      to: box(500, 100 + k * 140),
    }));
    const { coarse } = routeAll(reqs, [src, wall, ...reqs.map((r) => r.to)]);
    const cells = reqs.map((r) => new Set(coarse.get(r.id)?.cells));
    const common = [...(cells[0] as Set<string>)].filter((c) => cells.every((s) => s.has(c)));
    expect(common.length).toBeGreaterThan(2);
  });
});

describe('curves', () => {
  it('turns round a card in one corner at its clearance, not early in kinks', () => {
    const a = box(0, 0, 300, 200);
    const b = box(1300, 900, 300, 200);
    const card = box(700, 400, 300, 200);
    const { routes } = routeAll(
      [{ id: 'l', fromItem: 'a', toItem: 'b', from: a, to: b }],
      [a, b, card],
    );
    const inner = routes.get('l')?.points.slice(2, -2) ?? [];
    expect(inner).toEqual([{ x: 700 - ROUTE_MARGIN, y: 600 + ROUTE_MARGIN }]);
  });
  it('leaves and enters square to the sides', () => {
    const a = box(0, 0);
    const b = box(600, 0);
    const wall = box(260, -20, 120, 120);
    const { routes } = routeAll(
      [{ id: 'l', fromItem: 'a', toItem: 'b', from: a, to: b }],
      [a, b, wall],
    );
    const curve = curveOf(routes.get('l') as never, 0);
    const first = curve[0];
    const last = curve[curve.length - 1];
    expect(first?.c1.y).toBeCloseTo(first?.p0.y as number);
    expect(first?.c1.x).toBeGreaterThan(first?.p0.x as number);
    expect(last?.c2.y).toBeCloseTo(last?.p1.y as number);
    expect(last?.c2.x).toBeLessThan(last?.p1.x as number);
    expect(hitsAny(sampleCurve(curve), wall)).toBe(false);
  });

  it('samples to a stable polyline and finds its middle by length', () => {
    const a = box(0, 0);
    const b = box(400, 0);
    const { routes } = routeAll([{ id: 'l', fromItem: 'a', toItem: 'b', from: a, to: b }], [a, b]);
    const pts = sampleCurve(curveOf(routes.get('l') as never, 0));
    expect(pts[0]).toEqual({ x: 120, y: 40 });
    expect(pts[pts.length - 1]).toEqual({ x: 400, y: 40 });
    expect(polylineMiddle(pts).at.x).toBeCloseTo(260);
    expect(resample(pts, 5)).toHaveLength(5);
  });
});

describe('shared fixtures (held equal by the Rust port in server/src/agent/place.rs)', () => {
  for (const c of fixtures) {
    it(c.name, () => {
      const r = routeOne(c.a, c.b, c.obstacles);
      expect({ cells: r.cells, crossed: r.crossed, length: r.length }).toEqual(c.expect);
    });
  }
});
