import {
  asItemId,
  asLinkId,
  type CanvasItem,
  DEFAULT_APPEARANCE,
  FULL_CROP,
  type Link,
  type Vec2,
} from '@visarium/canvas-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Layout } from './layout';
import {
  anchorBox,
  chainOf,
  defaultLinkType,
  distanceToSegment,
  dragPath,
  elementAt,
  fractionNear,
  groupDrawing,
  groupLinks,
  humanize,
  type LinkGroup,
  LinkRoutes,
  labelBox,
  linkCounts,
  linkInReach,
  linkNear,
  linkPhrase,
  linkPoints,
  nearestPoints,
  nextLinkType,
  pointAlong,
  ROUTE_EASE_MS,
  Springs,
  segmentBetween,
  settle,
  sourceColours,
  tagAt,
} from './links';
import type { ObjectView } from './store';

const flow: CanvasItem = {
  id: asItemId('flow'),
  transform: { x: 0, y: 0, width: 400, height: 200, rotation: 0 },
  z: 1,
  content: { kind: 'diagram', lang: 'mermaid', source: 'flowchart LR\n  API --> Pay' },
  appearance: DEFAULT_APPEARANCE,
  crop: FULL_CROP,
};
const layout = {
  width: 400,
  height: 200,
  hits: [],
  elements: new Map([
    ['API', { x: 20, y: 80, width: 100, height: 40 }],
    ['Pay', { x: 260, y: 80, width: 120, height: 40 }],
  ]),
  svg: () => '',
} as unknown as Layout;
const view: ObjectView = { layout, key: 'k', stale: false };

// Routing runs in time slices; a frozen clock lets one slice finish the job,
// however slow the machine. Tests of slicing set their own clock.
beforeEach(() => {
  vi.spyOn(performance, 'now').mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('links', () => {
  it('start with a type that says what they are dragged from', () => {
    expect(defaultLinkType({ kind: 'checklist', title: '', tasks: [] })).toBe('implements');
    expect(defaultLinkType(flow.content)).toBe('depends-on');
    expect(defaultLinkType({ kind: 'note', source: '' })).toBe('describes');
    expect(
      ['describes', 'comments', 'implements', 'depends-on'].map((t) => nextLinkType(t as never)),
    ).toEqual(['comments', 'implements', 'depends-on', 'describes']);
    // A data link keeps its type: switching would grant or revoke access.
    expect(nextLinkType('feeds')).toBe('feeds');
    expect(nextLinkType('updates')).toBe('updates');
  });

  it('find the smallest element under a point', () => {
    expect(elementAt(layout, { x: 300, y: 100 })).toBe('Pay');
    expect(elementAt(layout, { x: 200, y: 100 })).toBeUndefined();
  });

  it('attach to an element where it is, and to the whole item when it is gone', () => {
    // The item's top-left is (-200, -100): Pay is at world (60..180, -20..20).
    expect(anchorBox(flow, view, 'Pay', flow.transform)).toEqual({
      box: { minX: 60, minY: -20, maxX: 180, maxY: 20 },
      broken: false,
    });
    const gone = anchorBox(flow, view, 'Payments', flow.transform);
    expect(gone.broken).toBe(true);
    expect(gone.box).toEqual({ minX: -200, minY: -100, maxX: 200, maxY: 100 });
    expect(
      anchorBox(flow, undefined, 'Pay', flow.transform).broken,
      'not laid out yet is unknown, not broken',
    ).toBe(false);
  });

  it('run edge to edge and are found near their line', () => {
    const s = segmentBetween(
      { minX: -100, minY: -10, maxX: -50, maxY: 10 },
      { minX: 50, minY: -10, maxX: 100, maxY: 10 },
      1,
    );
    expect(s.from).toEqual({ x: -46, y: 0 });
    expect(s.to).toEqual({ x: 44, y: 0 });
    expect(distanceToSegment({ x: 0, y: 5 }, s)).toBe(5);
    const link = {
      id: asLinkId('l'),
      from: { itemId: flow.id },
      to: { itemId: flow.id },
      linkType: 'describes' as const,
    };
    const drawn = [
      {
        link,
        segment: s,
        path: [s.from, s.to],
        from: { box: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, broken: false },
        to: { box: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, broken: false },
        count: 1,
        faded: false,
        labelled: false,
      },
    ];
    expect(linkNear(drawn, { x: 0, y: 5 }, 6)?.link.id).toBe('l');
    expect(linkNear(drawn, { x: 0, y: 9 }, 6)).toBeUndefined();
  });

  it('join the nearest points of their anchors (canvas/link-geometry)', () => {
    const r = (minX: number, minY: number, maxX: number, maxY: number) => ({
      minX,
      minY,
      maxX,
      maxY,
    });
    // Overlapping x: a vertical line through the middle of the overlap.
    expect(nearestPoints(r(0, 0, 100, 50), r(60, 200, 200, 300))).toEqual({
      from: { x: 80, y: 50 },
      to: { x: 80, y: 200 },
    });
    // Overlapping y: horizontal.
    expect(nearestPoints(r(0, 0, 100, 100), r(300, 50, 400, 300))).toEqual({
      from: { x: 100, y: 75 },
      to: { x: 300, y: 75 },
    });
    // Neither: corner to corner.
    expect(nearestPoints(r(0, 0, 100, 100), r(300, 300, 400, 400))).toEqual({
      from: { x: 100, y: 100 },
      to: { x: 300, y: 300 },
    });
    // A note above and left of a tall lifeline lands on the lifeline's head.
    const note = r(100, -260, 500, -140);
    const lifeline = r(410, 0, 430, 800);
    const s = segmentBetween(note, lifeline, 1);
    expect(Math.abs(s.to.x - 420)).toBeLessThan(6); // pad pulls the end back along the diagonal
    expect(s.to.y).toBeLessThan(0);
    expect(s.to.y).toBeGreaterThan(-10);
    expect(s.from.x).toBeLessThan(310); // origin near the note's bottom-edge middle (300)
  });

  it('start at the middle of the source edge facing the target', () => {
    const r = (minX: number, minY: number, maxX: number, maxY: number) => ({
      minX,
      minY,
      maxX,
      maxY,
    });
    expect(linkPoints(r(0, 0, 100, 50), r(60, 200, 200, 300))).toEqual({
      from: { x: 50, y: 50 },
      to: { x: 80, y: 200 },
    });
    expect(linkPoints(r(0, 0, 100, 100), r(300, 50, 400, 300))).toEqual({
      from: { x: 100, y: 50 },
      to: { x: 300, y: 75 },
    });
    // Apart on both axes: the wider gap's edge.
    expect(linkPoints(r(0, 0, 100, 100), r(300, 150, 400, 250))).toEqual({
      from: { x: 100, y: 50 },
      to: { x: 300, y: 150 },
    });
  });
});

describe('grouping and focus (canvas/links)', () => {
  const note = asItemId('note');
  const flowId = asItemId('flow');
  const other = asItemId('other');
  const to = (n: number, from = note, at = flowId) => ({
    id: asLinkId(`l${n}`),
    from: { itemId: from, element: null },
    to: { itemId: at, element: `E${n}` },
    linkType: 'describes' as const,
  });
  const five = [1, 2, 3, 4, 5].map((n) => to(n));
  const none = { items: new Set<never>(), links: new Set<never>() };

  it('makes one group of five links from a note to a diagram', () => {
    const groups = groupLinks(five);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.links).toHaveLength(5);
    expect(groupDrawing(groups[0] as LinkGroup, none)).toEqual({
      fanned: false,
      labelled: false,
      strength: 'full',
    });
  });

  it('keeps opposite directions apart', () => {
    expect(groupLinks([to(1), to(2, flowId, note)])).toHaveLength(2);
  });

  it('draws a group of one to its element, as before', () => {
    const [one] = groupLinks([to(1)]);
    expect(groupDrawing(one as LinkGroup, none)).toEqual({
      fanned: true,
      labelled: false,
      strength: 'full',
    });
  });

  it('fans out when either end is in focus, and fades the rest', () => {
    const [g, elsewhere] = groupLinks([...five, to(9, other, asItemId('far'))]);
    for (const end of [note, flowId]) {
      const focus = { items: new Set([end]), links: new Set<never>() };
      expect(groupDrawing(g as LinkGroup, focus)).toEqual({
        fanned: true,
        labelled: true,
        strength: 'full',
      });
      expect(groupDrawing(elsewhere as LinkGroup, focus).strength).toBe('faded');
      expect(groupDrawing(elsewhere as LinkGroup, focus, true).strength).toBe('hidden');
    }
    const byLink = { items: new Set<never>(), links: new Set([asLinkId('l3')]) };
    expect(groupDrawing(g as LinkGroup, byLink).fanned).toBe(true);
    expect(groupDrawing(g as LinkGroup, none, true).strength).toBe('hidden');
  });

  it('counts every link on each item', () => {
    const counts = linkCounts([...five, to(9, other)]);
    expect(counts.get(note)).toBe(5);
    expect(counts.get(flowId)).toBe(6);
    expect(counts.get(other)).toBe(1);
  });
});

describe('routed links (canvas/link-routing)', () => {
  const box = (x: number, y: number, w = 120, h = 80) => ({
    minX: x,
    minY: y,
    maxX: x + w,
    maxY: y + h,
  });
  const link = {
    id: asLinkId('l'),
    from: { itemId: asItemId('a') },
    to: { itemId: asItemId('b') },
    linkType: 'feeds' as const,
  };
  const drawn = (path: { x: number; y: number }[]) => ({
    link,
    segment: { from: path[0] as never, to: path[path.length - 1] as never },
    path,
    from: { box: box(0, 0), broken: false },
    to: { box: box(0, 0), broken: false },
    count: 1,
    faded: false,
    labelled: false,
  });

  it('are hit along their curve, not the chord between their ends', () => {
    // An arch: up from (0,0) over (50,-100) and down to (100,0).
    const d = drawn([
      { x: 0, y: 0 },
      { x: 50, y: -100 },
      { x: 100, y: 0 },
    ]);
    expect(linkNear([d], { x: 50, y: -98 }, 6)?.link.id).toBe('l');
    expect(linkNear([d], { x: 50, y: 0 }, 6)).toBeUndefined();
  });

  it('put the label halfway along the curve', () => {
    const d = drawn([
      { x: 0, y: 0 },
      { x: 0, y: -100 },
      { x: 100, y: -100 },
    ]);
    const r = labelBox(d, 1);
    expect((r.minX + r.maxX) / 2).toBeCloseTo(0);
    expect((r.minY + r.maxY) / 2).toBeCloseTo(-100);
  });

  it('keep a padded end pointing into its box, however far out', () => {
    const p = dragPath(
      { minX: 0, minY: 0, maxX: 100, maxY: 50 },
      { minX: 300, minY: 0, maxX: 400, maxY: 50 },
      0.1,
    );
    const tip = p[p.length - 1] as { x: number };
    const back = p[p.length - 2] as { x: number };
    expect(tip.x).toBeGreaterThan(back.x);
  });

  it('tag a data link where it enters, beside the arrowhead', () => {
    const t = tagAt(
      [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
      ],
      'load',
      1,
    );
    expect(t?.align).toBe('right');
    expect(t?.rect.maxX).toBeLessThanOrEqual(100);
  });

  it('walk an app’s chain up and down, through apps only', () => {
    const l = (
      id: string,
      from: string,
      to: string,
      linkType: 'feeds' | 'updates' | 'describes',
    ) => ({
      id: asLinkId(id),
      from: { itemId: asItemId(from) },
      to: { itemId: asItemId(to) },
      linkType,
    });
    const links = [
      l('1', 'n1', 'a1', 'feeds'),
      l('2', 'a1', 'a5', 'feeds'),
      l('3', 'a5', 'c1', 'updates'),
      l('4', 'n9', 'n1', 'describes'),
      l('5', 'n2', 'a9', 'feeds'),
    ];
    const isApp = (id: string) => id.startsWith('a');
    const chain = chainOf(links, asItemId('a5'), isApp as never);
    expect([...chain.links].sort()).toEqual(['1', '2', '3']);
    expect(chain.items.has(asItemId('n9'))).toBe(false);
  });

  it('reroute only what a change reaches, and ease into the new path', () => {
    const routes = new LinkRoutes();
    const a = box(0, 0);
    const b = box(600, 0);
    const far = box(0, 2000);
    const far2 = box(600, 2000);
    const reqs = [
      { id: 'near', fromItem: 'a', toItem: 'b', from: a, to: b },
      { id: 'far', fromItem: 'c', toItem: 'd', from: far, to: far2 },
    ];
    routes.update(reqs, () => [a, b, far, far2], 0, 0);
    const nearBefore = routes.path('near', 1, 0);
    const farBefore = routes.path('far', 1, 0);
    // A card lands between the far pair only.
    routes.update(reqs, () => [a, b, far, far2, box(260, 1980, 120, 120)], 1000, 1);
    expect(routes.path('near', 1, 2000)).toEqual(nearBefore);
    const settled = routes.path('far', 1, 2000);
    expect(settled).not.toEqual(farBefore);
    expect(routes.easing(1050)).toBe(true);
    expect(routes.path('far', 1, 1050)).not.toEqual(settled);
    expect(routes.easing(1500)).toBe(false);
  });

  it('a card settling by a few units moves its link ends and reroutes nothing', () => {
    const routes = new LinkRoutes();
    // 130 wide: a 3-unit change stays within its half cell and its first cell.
    const a = box(0, 0, 130);
    const b = box(600, 0);
    const wall = box(300, -60, 60, 200);
    const req = (from: typeof a) => ({ id: 'l', fromItem: 'a', toItem: 'b', from, to: b });
    let gathered = 0;
    const gather = () => {
      gathered++;
      return [a, b, wall];
    };
    routes.update([req(a)], gather, 0, 0);
    const before = routes.path('l', 1, 0) as Vec2[];
    // Its text laid out: the card is 3 units narrower, the document unchanged.
    const settled = { ...a, maxX: a.maxX - 3 };
    routes.update([req(settled)], gather, 10, 0);
    const after = routes.path('l', 1, 10) as Vec2[];
    expect(gathered).toBe(1);
    expect(routes.easing(10)).toBe(false);
    expect((after[0] as Vec2).x).toBeCloseTo((before[0] as Vec2).x - 3);
    expect(after.length).toBe(before.length);
  });

  it('routes a board over several frames when one frame cannot hold it', () => {
    // Each read of the clock is a whole slice later: one search per frame.
    let t = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (t += 100));
    try {
      const routes = new LinkRoutes();
      const a = box(0, 0);
      const b = box(600, 0);
      const c = box(0, 400);
      const wall = box(300, -60, 60, 600);
      const reqs = [
        { id: 'l1', fromItem: 'a', toItem: 'b', from: a, to: b },
        { id: 'l2', fromItem: 'c', toItem: 'b', from: c, to: b },
      ];
      const gather = () => [a, b, c, wall];
      routes.update(reqs, gather, 0, 0);
      expect(routes.path('l1', 1, 0) ?? routes.path('l2', 1, 0)).toBeUndefined();
      expect(routes.easing(0)).toBe(true);
      for (let f = 1; f < 5; f++) routes.update(reqs, gather, f * 16, 0);
      expect(routes.path('l1', 1, 80)).toBeDefined();
      expect(routes.path('l2', 1, 80)).toBeDefined();
      expect(routes.easing(80)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('link words and colours (canvas/links)', () => {
  const l = (from: string, extra: object = {}) =>
    ({
      id: asLinkId(from),
      from: { itemId: asItemId(from) },
      to: { itemId: asItemId('z') },
      linkType: 'feeds',
      ...extra,
    }) as Link;
  it('says names as people write them', () => {
    expect(humanize('battery_kwh')).toBe('Battery kWh');
    expect(humanize('loadWh')).toBe('Load Wh');
    expect(humanize('HTML')).toBe('HTML');
    expect(linkPhrase(l('a', { view: 'outputs', path: 'loadWh', name: 'kwh' }))).toBe(
      'Load Wh → kWh',
    );
    expect(linkPhrase(l('a', { view: 'tables', name: 'tables' }))).toBe('Tables');
    expect(linkPhrase(l('a', { linkType: 'depends-on' }))).toBe('depends on');
  });
  it('gives each source its own colour, and a new source the next one', () => {
    const c = sourceColours([l('b'), l('a'), l('a'), l('c')], ['1', '2']);
    expect([c.get(asItemId('a')), c.get(asItemId('b')), c.get(asItemId('c'))]).toEqual([
      '1',
      '2',
      '1',
    ]);
  });
});

describe('a label slides to the pointer (canvas/links)', () => {
  const path = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
  ];
  it('finds how far along the nearest point lies, and that point again', () => {
    expect(fractionNear(path, { x: 25, y: 10 })).toBeCloseTo(0.125);
    expect(fractionNear(path, { x: 130, y: 50 })).toBeCloseTo(0.75);
    expect(pointAlong(path, 0.75)).toEqual({ x: 100, y: 50 });
    expect(pointAlong(path, 2)).toEqual({ x: 100, y: 100 });
  });
});

describe('which link the pointer means (canvas/links)', () => {
  const drawn = (id: string, y: number) =>
    ({
      link: {
        id: asLinkId(id),
        from: { itemId: asItemId('a') },
        to: { itemId: asItemId('b') },
        linkType: 'describes',
      },
      count: 1,
      path: [
        { x: 0, y },
        { x: 200, y },
      ],
    }) as unknown as Parameters<typeof linkInReach>[0][number];
  const two = [drawn('top', 0), drawn('bottom', 20)];
  it('reaches a link near the pointer, not only on it, and nothing past reach', () => {
    expect(linkInReach(two, { x: 50, y: -12 }, 14, 6)?.link.id).toBe('top');
    expect(linkInReach(two, { x: 50, y: -20 }, 14, 6)).toBeUndefined();
  });
  it('keeps the lit link against a neighbour only slightly closer', () => {
    // 11 from top, 9 from bottom: bottom is nearer, but not by more than 6.
    expect(linkInReach(two, { x: 50, y: 11 }, 14, 6)?.link.id).toBe('bottom');
    expect(linkInReach(two, { x: 50, y: 11 }, 14, 6, asLinkId('top'))?.link.id).toBe('top');
    // 17 from top, out of its reach: bottom takes it.
    expect(linkInReach(two, { x: 50, y: 17 }, 14, 6, asLinkId('top'))?.link.id).toBe('bottom');
  });
});

describe('links move with weight (canvas/link-motion)', () => {
  const box = (x: number, y: number) => ({ minX: x, minY: y, maxX: x + 120, maxY: y + 80 });
  it('a spring reaches its target and stops asking to be drawn; still ones snap', () => {
    const s = new Springs();
    let x = 0;
    for (let t = 0; t <= 2000; t += 16) {
      s.frame(t);
      x = s.get('k', 10, 260, 32, 0);
    }
    expect(x).toBe(10);
    expect(s.moving).toBe(false);
    const still = new Springs(true);
    still.frame(0);
    expect(still.get('k', 10, 260, 32, 0)).toBe(10);
  });
  it('a reroute overshoots a little and lands', () => {
    const peak = Math.max(...Array.from({ length: 50 }, (_, k) => settle(k / 50)));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(1.15);
    expect(settle(1)).toBe(1);
  });
  it('a dropped link eases from the shape it was dragged as, not its old route', () => {
    const routes = new LinkRoutes();
    const a = box(0, 0);
    const b = box(600, 0);
    const req = { id: 'l', fromItem: 'a', toItem: 'b', from: a, to: b };
    routes.update([req], () => [a, b], 0, 0);
    routes.path('l', 1, 0);
    // Dragged: not routed, drawn as a curve far below.
    routes.update([], () => [a, b], 10, 1);
    const held = [
      { x: 0, y: 900 },
      { x: 600, y: 900 },
    ];
    routes.hold('l', held);
    routes.update([req], () => [a, b], 20, 2);
    const first = routes.path('l', 1, 20);
    expect(first?.[0]?.y).toBeCloseTo(900);
    expect(routes.path('l', 1, 20 + ROUTE_EASE_MS)?.[0]?.y).toBeLessThan(100);
  });
});
