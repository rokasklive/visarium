/**
 * Link routes (canvas/link-routing): the path a link takes between two boxes,
 * laid like a cable rather than drawn as a ruler line.
 *
 * Each end leaves from the side facing the other. With a clear line between
 * the two ports the link is one cubic; otherwise a soft-cost A* over a coarse
 * grid finds the way: items cost a lot to cross but not infinitely (a route
 * yields and cuts a corner when going around is absurd), their margins a
 * little, and each turn a little. Many links are routed together so unrelated
 * ones spread into lanes and ones sharing an end gather into a bundle.
 *
 * The coarse search (`routeOne`) is ported to Rust in server/src/agent/place.rs
 * and held equal to this one by routes.fixtures.json; smoothing, ports spread
 * along a side, lanes and bundles are the board's alone.
 */

import type { Rect, Vec2 } from './geometry';

/** Grid cell, world units: the same as the board's placement grid. */
export const ROUTE_CELL = 24;
/** Clearance a route keeps from items when it can. */
export const ROUTE_MARGIN = 12;
/** How far beyond the two ends the search may wander, in cells. */
const WINDOW = 6;
/** Cost multipliers: inside an item, in its margin. Finite, so a route can yield. */
const ITEM_COST = 20;
const MARGIN_COST = 3;
/** The widest a route's corner is rounded, world units: a bend, not a sweep. */
const CORNER_MAX = 40;
/** Cost of a change of direction, in cells. */
const TURN_COST = 0.5;
/** Bundling: a cell an unrelated route uses costs this much more; one sharing an end, this factor. */
const LANE_COST = 0.4;
const BUNDLE_FACTOR = 0.7;
const SQRT2 = Math.SQRT2;

/** The eight directions, in a fixed order both ports search in. */
const DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
];

export interface Port {
  readonly at: Vec2;
  /** Unit outward normal of the side it leaves or enters. */
  readonly normal: Vec2;
}

export interface Ports {
  readonly from: Port;
  readonly to: Port;
  /** The boxes overlap: no side faces the other, the link is a straight line. */
  readonly overlap: boolean;
}

/**
 * The ports of a link between two boxes: the sides that face each other across
 * the wider gap. Where the boxes overlap along the other axis both ends sit
 * level in the middle of the overlap; otherwise each at its side's middle.
 */
export function ports(a: Rect, b: Rect): Ports {
  const gapX = Math.max(b.minX - a.maxX, a.minX - b.maxX);
  const gapY = Math.max(b.minY - a.maxY, a.minY - b.maxY);
  if (gapX <= 0 && gapY <= 0) {
    const mid = (a0: number, a1: number, b0: number, b1: number) =>
      (Math.max(a0, b0) + Math.min(a1, b1)) / 2;
    const at = { x: mid(a.minX, a.maxX, b.minX, b.maxX), y: mid(a.minY, a.maxY, b.minY, b.maxY) };
    return {
      from: { at, normal: { x: 0, y: 0 } },
      to: { at, normal: { x: 0, y: 0 } },
      overlap: true,
    };
  }
  const across = (a0: number, a1: number, b0: number, b1: number): [number, number] => {
    const lo = Math.max(a0, b0);
    const hi = Math.min(a1, b1);
    return lo <= hi ? [(lo + hi) / 2, (lo + hi) / 2] : [(a0 + a1) / 2, (b0 + b1) / 2];
  };
  if (gapY >= gapX) {
    const down = b.minY > a.maxY;
    const [ax, bx] = across(a.minX, a.maxX, b.minX, b.maxX);
    const s = down ? 1 : -1;
    return {
      from: { at: { x: ax, y: down ? a.maxY : a.minY }, normal: { x: 0, y: s } },
      to: { at: { x: bx, y: down ? b.minY : b.maxY }, normal: { x: 0, y: -s } },
      overlap: false,
    };
  }
  const right = b.minX > a.maxX;
  const [ay, by] = across(a.minY, a.maxY, b.minY, b.maxY);
  const s = right ? 1 : -1;
  return {
    from: { at: { x: right ? a.maxX : a.minX, y: ay }, normal: { x: s, y: 0 } },
    to: { at: { x: right ? b.minX : b.maxX, y: by }, normal: { x: -s, y: 0 } },
    overlap: false,
  };
}

/** Whether a segment passes through a rectangle's interior (Liang–Barsky); touching is not. */
export function segmentHits(p: Vec2, q: Vec2, r: Rect): boolean {
  const dx = q.x - p.x;
  const dy = q.y - p.y;
  let t0 = 0;
  let t1 = 1;
  for (const [pp, qq] of [
    [-dx, p.x - r.minX],
    [dx, r.maxX - p.x],
    [-dy, p.y - r.minY],
    [dy, r.maxY - p.y],
  ] as const) {
    if (pp === 0) {
      if (qq <= 0) return false;
    } else {
      const t = qq / pp;
      if (pp < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
      if (t0 >= t1) return false;
    }
  }
  return t1 - t0 > 1e-6;
}

const grow = (r: Rect, d: number): Rect => ({
  minX: r.minX - d,
  minY: r.minY - d,
  maxX: r.maxX + d,
  maxY: r.maxY + d,
});

const inside = (r: Rect, x: number, y: number) =>
  x > r.minX && x < r.maxX && y > r.minY && y < r.maxY;

/** A coarse route: a polyline from port to port, and what it went through. */
export interface CoarseRoute {
  readonly ports: Ports;
  /** Port, a stub off it, the grid cells' centres, a stub, port. Two points for a clear shot. */
  readonly points: readonly Vec2[];
  /** Grid cells walked, as `x,y` keys; empty for a clear shot. */
  readonly cells: readonly string[];
  /** Indices into `obstacles` of the items the route passes through. */
  readonly crossed: readonly number[];
  readonly length: number;
}

export interface RouteOptions {
  /** Ports to use instead of the sides' middles. */
  readonly ports?: Ports;
  /**
   * Extra cost of stepping onto cell (x, y) (bundles and lanes), and a factor
   * on it. Called for every step the search weighs, so it takes numbers and
   * may hand back the same object each time.
   */
  readonly cellCost?: ((x: number, y: number) => { add: number; factor: number }) | undefined;
}

/**
 * One link's coarse route between boxes `a` and `b` among `obstacles` (every
 * item, the ends' own included: a route does not wrap through its own card).
 * Deterministic: equal inputs give equal routes here and in Rust.
 */
export function routeOne(
  a: Rect,
  b: Rect,
  obstacles: readonly Rect[],
  opts: RouteOptions = {},
): CoarseRoute {
  const p = opts.ports ?? ports(a, b);
  const from = p.from.at;
  const to = p.to.at;
  const straight = Math.hypot(to.x - from.x, to.y - from.y);
  if (p.overlap) return { ports: p, points: [from, to], cells: [], crossed: [], length: straight };
  const others = obstacles.map((r, i) => ({ r, i })).filter(({ r }) => !same(r, a) && !same(r, b));
  if (!others.some(({ r }) => segmentHits(from, to, grow(r, ROUTE_MARGIN))))
    return { ports: p, points: [from, to], cells: [], crossed: [], length: straight };

  const C = ROUTE_CELL;
  const minX = Math.floor((Math.min(a.minX, b.minX) - WINDOW * C) / C);
  const minY = Math.floor((Math.min(a.minY, b.minY) - WINDOW * C) / C);
  const maxX = Math.ceil((Math.max(a.maxX, b.maxX) + WINDOW * C) / C);
  const maxY = Math.ceil((Math.max(a.maxY, b.maxY) + WINDOW * C) / C);
  const w = maxX - minX;
  const h = maxY - minY;
  const near = obstacles.filter(
    (r) => r.maxX > minX * C && r.minX < maxX * C && r.maxY > minY * C && r.minY < maxY * C,
  );
  const weight = new Float64Array(w * h);
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const x = (minX + i + 0.5) * C;
      const y = (minY + j + 0.5) * C;
      let m = 1;
      for (const r of near) {
        if (inside(r, x, y)) {
          m = ITEM_COST;
          break;
        }
        if (inside(grow(r, ROUTE_MARGIN), x, y)) m = MARGIN_COST;
      }
      weight[j * w + i] = m;
    }
  const cellOf = (v: Vec2) => [Math.floor(v.x / C) - minX, Math.floor(v.y / C) - minY] as const;
  const [sx, sy] = cellOf({ x: from.x + p.from.normal.x * C, y: from.y + p.from.normal.y * C });
  const [gx, gy] = cellOf({ x: to.x + p.to.normal.x * C, y: to.y + p.to.normal.y * C });
  const dirOf = (n: Vec2) =>
    DIRS.findIndex(([x, y]) => x === Math.sign(n.x) && y === Math.sign(n.y));
  const startDir = dirOf(p.from.normal);
  const endDir = dirOf({ x: -p.to.normal.x, y: -p.to.normal.y });
  const hOf = (i: number, j: number) => {
    const dx = Math.abs(i - gx);
    const dy = Math.abs(j - gy);
    return Math.max(dx, dy) + (SQRT2 - 1) * Math.min(dx, dy);
  };
  const g = new Float64Array(w * h * 8).fill(Number.POSITIVE_INFINITY);
  const prev = new Int32Array(w * h * 8).fill(-1);
  const heap = new Heap();
  const s0 = (sy * w + sx) * 8 + startDir;
  if (inGrid(sx, sy, w, h) && inGrid(gx, gy, w, h)) {
    g[s0] = 0;
    heap.push(hOf(sx, sy), s0);
  }
  let goal = -1;
  while (heap.size > 0) {
    const [f, s] = heap.pop();
    const cell = s >> 3;
    const d = s & 7;
    const i = cell % w;
    const j = (cell - i) / w;
    if (f - hOf(i, j) > (g[s] as number) + 1e-9) continue;
    if (i === gx && j === gy) {
      goal = s;
      break;
    }
    for (let nd = 0; nd < 8; nd++) {
      const [dx, dy] = DIRS[nd] as readonly [number, number];
      const ni = i + dx;
      const nj = j + dy;
      if (!inGrid(ni, nj, w, h)) continue;
      const ncell = nj * w + ni;
      let step = (dx !== 0 && dy !== 0 ? SQRT2 : 1) * (weight[ncell] as number);
      if (opts.cellCost) {
        const extra = opts.cellCost(minX + ni, minY + nj);
        step = step * extra.factor + extra.add;
      }
      if (nd !== d) step += TURN_COST;
      if (ni === gx && nj === gy && nd !== endDir) step += TURN_COST;
      const ns = ncell * 8 + nd;
      const ng = (g[s] as number) + step;
      if (ng < (g[ns] as number) - 1e-9) {
        g[ns] = ng;
        prev[ns] = s;
        heap.push(ng + hOf(ni, nj), ns);
      }
    }
  }
  if (goal < 0) return { ports: p, points: [from, to], cells: [], crossed: [], length: straight };
  const walked: number[] = [];
  for (let s = goal; s >= 0; s = prev[s] as number) walked.push(s >> 3);
  walked.reverse();
  const centre = (cell: number): Vec2 => {
    const i = cell % w;
    return { x: (minX + i + 0.5) * C, y: (minY + (cell - i) / w + 0.5) * C };
  };
  const points: Vec2[] = [from, ...walked.map(centre), to];
  let length = 0;
  for (let k = 1; k < points.length; k++) {
    const u = points[k - 1] as Vec2;
    const v = points[k] as Vec2;
    length += Math.hypot(v.x - u.x, v.y - u.y);
  }
  const crossed = others
    .filter(({ r }) => points.some((u, k) => k > 0 && segmentHits(points[k - 1] as Vec2, u, r)))
    .map(({ i }) => i);
  const cells = walked.map((c) => {
    const i = c % w;
    return `${minX + i},${minY + (c - i) / w}`;
  });
  return { ports: p, points, cells, crossed, length };
}

const same = (r: Rect, s: Rect) =>
  r.minX === s.minX && r.minY === s.minY && r.maxX === s.maxX && r.maxY === s.maxY;
const inGrid = (i: number, j: number, w: number, h: number) => i >= 0 && j >= 0 && i < w && j < h;

/** A binary min-heap of (priority, state), ties broken by insertion order, as in Rust. */
class Heap {
  #f: number[] = [];
  #s: number[] = [];
  #n: number[] = [];
  #seq = 0;
  get size() {
    return this.#f.length;
  }
  #less(a: number, b: number) {
    const fa = this.#f[a] as number;
    const fb = this.#f[b] as number;
    return fa < fb || (fa === fb && (this.#n[a] as number) < (this.#n[b] as number));
  }
  #swap(a: number, b: number) {
    // Each array by hand: this runs for every step of every search.
    const f = this.#f;
    const s = this.#s;
    const n = this.#n;
    const tf = f[a] as number;
    f[a] = f[b] as number;
    f[b] = tf;
    const ts = s[a] as number;
    s[a] = s[b] as number;
    s[b] = ts;
    const tn = n[a] as number;
    n[a] = n[b] as number;
    n[b] = tn;
  }
  push(f: number, s: number) {
    this.#f.push(f);
    this.#s.push(s);
    this.#n.push(this.#seq++);
    let i = this.#f.length - 1;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (!this.#less(i, up)) break;
      this.#swap(i, up);
      i = up;
    }
  }
  pop(): [number, number] {
    const top: [number, number] = [this.#f[0] as number, this.#s[0] as number];
    const last = this.#f.length - 1;
    this.#swap(0, last);
    this.#f.pop();
    this.#s.pop();
    this.#n.pop();
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < this.#f.length && this.#less(l, m)) m = l;
      if (r < this.#f.length && this.#less(r, m)) m = r;
      if (m === i) break;
      this.#swap(i, m);
      i = m;
    }
    return top;
  }
}

// --- many links: ports along a side, bundles, lanes -------------------------

export interface RouteRequest {
  readonly id: string;
  readonly fromItem: string;
  readonly toItem: string;
  readonly from: Rect;
  readonly to: Rect;
  /** Boxes left out of this link's obstacles: the items its ends sit inside, for an element anchor. */
  readonly own?: readonly Rect[] | undefined;
}

/** A link's routed path, ready to smooth: kept points, each with its lane. */
export interface RoutedLink {
  readonly id: string;
  readonly ports: Ports;
  /** Corner points worth keeping, port to port. */
  readonly points: readonly Vec2[];
  /** Per point: its lane, in lane widths from the bundle's middle (0 alone). */
  readonly lanes: readonly number[];
  readonly direct: boolean;
}

/** Ports of many links, spread along each side they share and ordered so they do not cross there. */
export function spreadPorts(reqs: readonly RouteRequest[]): Map<string, Ports> {
  const base = new Map(reqs.map((r) => [r.id, ports(r.from, r.to)]));
  const sides = new Map<string, { id: string; end: 'from' | 'to'; along: number }[]>();
  for (const r of reqs) {
    const p = base.get(r.id) as Ports;
    if (p.overlap) continue;
    for (const end of ['from', 'to'] as const) {
      const me = p[end];
      const other = p[end === 'from' ? 'to' : 'from'].at;
      const vertical = me.normal.x !== 0;
      const key = `${end === 'from' ? r.fromItem : r.toItem}|${me.normal.x},${me.normal.y}`;
      const list = sides.get(key) ?? [];
      list.push({ id: r.id, end, along: vertical ? other.y : other.x });
      sides.set(key, list);
    }
  }
  const out = new Map<string, { from: Port; to: Port; overlap: boolean }>();
  for (const [id, p] of base) out.set(id, { from: p.from, to: p.to, overlap: p.overlap });
  for (const [key, list] of sides) {
    if (list.length < 2) continue;
    list.sort((u, v) => u.along - v.along || (u.id < v.id ? -1 : 1));
    const first = list[0] as (typeof list)[number];
    const req = reqs.find((r) => r.id === first.id) as RouteRequest;
    const box = first.end === 'from' ? req.from : req.to;
    const vertical = key.endsWith('|1,0') || key.endsWith('|-1,0');
    const lo = vertical ? box.minY : box.minX;
    const hi = vertical ? box.maxY : box.maxX;
    const gap = Math.min((hi - lo) / (list.length + 1), 28);
    const centre = (lo + hi) / 2;
    list.forEach((e, k) => {
      const q = out.get(e.id) as { from: Port; to: Port; overlap: boolean };
      const at = centre + (k - (list.length - 1) / 2) * gap;
      const port = q[e.end];
      q[e.end] = {
        normal: port.normal,
        at: vertical ? { x: port.at.x, y: at } : { x: at, y: port.at.y },
      };
    });
  }
  return out;
}

/**
 * Route many links together: longest first, each one's cells making the next
 * ones spread out (unrelated) or gather (sharing an end); then string-pull
 * each route to its corners and give every point its lane. `keep` holds
 * coarse routes still valid from before, by link id; they are not rerouted.
 */
export function routeAll(
  reqs: readonly RouteRequest[],
  obstacles: readonly Rect[],
  keep: ReadonlyMap<string, CoarseRoute> = new Map(),
): RouteResult {
  const steps = routeAllSteps(reqs, obstacles, keep);
  for (;;) {
    const s = steps.next();
    if (s.done) return s.value;
  }
}

export interface RouteResult {
  readonly routes: Map<string, RoutedLink>;
  readonly coarse: Map<string, CoarseRoute>;
}

/**
 * `routeAll`, one link at a time: it pauses after each search, handing back
 * the coarse routes found so far, so a caller can spread a board's routing
 * over frames. Run to the end, it returns exactly what `routeAll` does.
 */
export function* routeAllSteps(
  reqs: readonly RouteRequest[],
  obstacles: readonly Rect[],
  keep: ReadonlyMap<string, CoarseRoute> = new Map(),
): Generator<ReadonlyMap<string, CoarseRoute>, RouteResult, void> {
  const placed = spreadPorts(reqs);
  const byId = new Map(reqs.map((r) => [r.id, r]));
  const usage = new Map<string, Set<string>>();
  // The same, keyed by number for the search's hot loop (cellKey).
  const usageAt = new Map<number, Set<string>>();
  const use = (id: string, cells: readonly string[]) => {
    for (const c of cells) {
      const s = usage.get(c) ?? new Set();
      s.add(id);
      usage.set(c, s);
      const [x, y] = c.split(',').map(Number) as [number, number];
      usageAt.set(cellKey(x, y), s);
    }
  };
  const coarse = new Map<string, CoarseRoute>();
  for (const [id, c] of keep) {
    if (!byId.has(id)) continue;
    coarse.set(id, c);
    use(id, c.cells);
  }
  const todo = reqs
    .filter((r) => !coarse.has(r.id))
    .map((r) => {
      const p = placed.get(r.id) as Ports;
      return { r, p, d: Math.hypot(p.to.at.x - p.from.at.x, p.to.at.y - p.from.at.y) };
    })
    .sort((u, v) => v.d - u.d || (u.r.id < v.r.id ? -1 : 1));
  for (const { r, p } of todo) {
    const shares = (other: string) => {
      const o = byId.get(other);
      return !!o && (o.fromItem === r.fromItem || o.toItem === r.toItem);
    };
    const hasUsage = usage.size > 0;
    const extra = { add: 0, factor: 1 };
    const c = routeOne(r.from, r.to, obstaclesOf(r, obstacles), {
      ports: p,
      cellCost: hasUsage
        ? (x, y) => {
            extra.add = 0;
            extra.factor = 1;
            const s = usageAt.get(cellKey(x, y));
            if (s)
              for (const o of s)
                if (shares(o)) extra.factor = BUNDLE_FACTOR;
                else extra.add += LANE_COST;
            return extra;
          }
        : undefined,
    });
    coarse.set(r.id, c);
    use(r.id, c.cells);
    yield coarse;
  }
  const routes = new Map<string, RoutedLink>();
  for (const r of reqs) {
    const c = coarse.get(r.id);
    if (!c) continue;
    routes.set(r.id, finish(r.id, c, obstaclesOf(r, obstacles), usage, coarse));
  }
  return { routes, coarse };
}

/** A grid cell as one number: exact for any board under 2^26 cells a side. */
const cellKey = (x: number, y: number) => (x + 2 ** 25) * 2 ** 26 + (y + 2 ** 25);

const obstaclesOf = (r: RouteRequest, all: readonly Rect[]) =>
  r.own?.length ? all.filter((o) => !r.own?.some((x) => same(o, x))) : all;

/** String-pull a coarse route to the corners that matter and give each its lane. */
function finish(
  id: string,
  c: CoarseRoute,
  obstacles: readonly Rect[],
  usage: ReadonlyMap<string, ReadonlySet<string>>,
  all: ReadonlyMap<string, CoarseRoute>,
): RoutedLink {
  if (c.cells.length === 0)
    return { id, ports: c.ports, points: c.points, lanes: c.points.map(() => 0), direct: true };
  const pts = c.points;
  // Lane of each point: its place among the links on the same cell, in the
  // order their targets lie across this link's way (then by id), so lanes
  // reach their ports without swapping sides.
  const lane = (k: number) => {
    const key = c.cells[k - 1];
    const s = key ? usage.get(key) : undefined;
    if (!s || s.size < 2) return 0;
    const a = pts[k - 1] as Vec2;
    const b = pts[k + 1] as Vec2;
    const across = (o: string) => {
      const t = all.get(o)?.ports.to.at ?? { x: 0, y: 0 };
      return -(b.y - a.y) * t.x + (b.x - a.x) * t.y;
    };
    const ids = [...s].sort((u, v) => across(u) - across(v) || (u < v ? -1 : 1));
    return ids.indexOf(id) - (ids.length - 1) / 2;
  };
  const lanes = pts.map((_, k) => (k === 0 || k === pts.length - 1 ? 0 : lane(k)));
  const C = ROUTE_CELL;
  const stubA = {
    x: c.ports.from.at.x + c.ports.from.normal.x * C,
    y: c.ports.from.at.y + c.ports.from.normal.y * C,
  };
  const stubB = {
    x: c.ports.to.at.x + c.ports.to.normal.x * C,
    y: c.ports.to.at.y + c.ports.to.normal.y * C,
  };
  // Items the route goes through anyway do not block its line of sight.
  const blocking = obstacles
    .filter((_, i) => !c.crossed.includes(i))
    .map((r) => grow(r, ROUTE_MARGIN / 2));
  const clear = (u: Vec2, v: Vec2) => !blocking.some((r) => segmentHits(u, v, r));
  // The first and last cells sit by the stubs, which stand in for them.
  const inner = pts.length > 4 ? pts.slice(2, -2) : pts.slice(1, -1);
  const innerLanes = pts.length > 4 ? lanes.slice(2, -2) : lanes.slice(1, -1);
  // From each kept point, on to the farthest point it can see.
  const chain = [stubA, ...inner, stubB];
  const chainLanes = [innerLanes[0] ?? 0, ...innerLanes, innerLanes[innerLanes.length - 1] ?? 0];
  const keptPts: Vec2[] = [stubA];
  const keptLanes: number[] = [chainLanes[0] as number];
  let i = 0;
  while (i < chain.length - 1) {
    let j = i + 1;
    while (j + 1 < chain.length && clear(chain[i] as Vec2, chain[j + 1] as Vec2)) j++;
    keptPts.push(chain[j] as Vec2);
    keptLanes.push(chainLanes[j] as number);
    i = j;
  }
  tighten(
    keptPts,
    keptLanes,
    clear,
    blocking.map((r) => grow(r, ROUTE_MARGIN / 2)),
  );
  return {
    id,
    ports: c.ports,
    points: [c.ports.from.at, ...keptPts, c.ports.to.at],
    lanes: [0, ...keptLanes, 0],
    direct: false,
  };
}

/**
 * Pulled to cell centres, a route turns up to a cell off the card it goes
 * round, often as two kinks where one corner would do, so its bend starts
 * early. Swap each corner, or pair of corners, for nothing or for one card
 * corner (`corners` are the cards grown by the clearance) when that is still
 * clear and shorter, counting each corner as a cell of length. Ends stay.
 */
function tighten(
  pts: Vec2[],
  lanes: number[],
  clear: (u: Vec2, v: Vec2) => boolean,
  boxes: readonly Rect[],
): void {
  const corners = boxes.flatMap((r) => [
    { x: r.minX, y: r.minY },
    { x: r.maxX, y: r.minY },
    { x: r.minX, y: r.maxY },
    { x: r.maxX, y: r.maxY },
  ]);
  const d = (u: Vec2, v: Vec2) => Math.hypot(v.x - u.x, v.y - u.y);
  for (let pass = 0, changed = true; changed && pass < 8; pass++) {
    changed = false;
    for (let k = 1; k < pts.length - 1; k++)
      for (let span = 2; span >= 1; span--) {
        const end = k + span;
        if (end > pts.length - 1) continue;
        const a = pts[k - 1] as Vec2;
        const b = pts[end] as Vec2;
        let now = span * ROUTE_CELL;
        for (let m = k; m <= end; m++) now += d(pts[m - 1] as Vec2, pts[m] as Vec2);
        let best: Vec2[] | undefined;
        let score = now - 1e-6;
        if (clear(a, b) && d(a, b) < score) {
          best = [];
          score = d(a, b);
        }
        for (const q of corners) {
          const len = d(a, q) + d(q, b) + ROUTE_CELL;
          if (len < score && clear(a, q) && clear(q, b)) {
            best = [q];
            score = len;
          }
        }
        if (!best) continue;
        pts.splice(k, span, ...best);
        lanes.splice(k, span, ...best.map(() => lanes[k] as number));
        changed = true;
      }
  }
}

// --- curves ------------------------------------------------------------------

export interface Cubic {
  readonly p0: Vec2;
  readonly c1: Vec2;
  readonly c2: Vec2;
  readonly p1: Vec2;
}

/**
 * The curve of a routed link, `lane` world units per lane apart: one cubic
 * for a direct link, else its runs with every corner rounded, leaving and
 * entering square to its sides.
 */
export function curveOf(r: RoutedLink, lane: number): Cubic[] {
  const { from, to } = r.ports;
  if (r.direct || r.points.length < 3) return [directCubic(from, to)];
  const pts = r.points.map((p, k) => {
    const l = (r.lanes[k] ?? 0) * lane;
    if (l === 0 || k === 0 || k === r.points.length - 1) return p;
    const a = r.points[k - 1] as Vec2;
    const b = r.points[k + 1] as Vec2;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    return { x: p.x - (dy / len) * l, y: p.y + (dx / len) * l };
  });
  // Straight runs with each corner rounded by up to half of either run:
  // smooth, and unlike a spline through the points it never overshoots.
  const out: Cubic[] = [];
  const line = (a: Vec2, b: Vec2): Cubic => ({
    p0: a,
    c1: { x: a.x + (b.x - a.x) / 3, y: a.y + (b.y - a.y) / 3 },
    c2: { x: a.x + ((b.x - a.x) * 2) / 3, y: a.y + ((b.y - a.y) * 2) / 3 },
    p1: b,
  });
  let at = pts[0] as Vec2;
  for (let k = 1; k < pts.length - 1; k++) {
    const a = pts[k - 1] as Vec2;
    const p = pts[k] as Vec2;
    const b = pts[k + 1] as Vec2;
    const la = Math.hypot(a.x - p.x, a.y - p.y);
    const lb = Math.hypot(b.x - p.x, b.y - p.y);
    if (la === 0 || lb === 0) continue;
    const r = Math.min(la / 2, lb / 2, CORNER_MAX);
    const p1 = { x: p.x + ((a.x - p.x) / la) * r, y: p.y + ((a.y - p.y) / la) * r };
    const p2 = { x: p.x + ((b.x - p.x) / lb) * r, y: p.y + ((b.y - p.y) / lb) * r };
    if (Math.hypot(p1.x - at.x, p1.y - at.y) > 1e-6) out.push(line(at, p1));
    out.push({
      p0: p1,
      c1: { x: p1.x + ((p.x - p1.x) * 2) / 3, y: p1.y + ((p.y - p1.y) * 2) / 3 },
      c2: { x: p2.x + ((p.x - p2.x) * 2) / 3, y: p2.y + ((p.y - p2.y) * 2) / 3 },
      p1: p2,
    });
    at = p2;
  }
  out.push(line(at, pts[pts.length - 1] as Vec2));
  return out;
}

/** One gentle bend between two ports, square to both sides. */
export function directCubic(from: Port, to: Port): Cubic {
  const d = Math.hypot(to.at.x - from.at.x, to.at.y - from.at.y);
  const k = Math.min(Math.max(d * 0.4, 16), 160);
  return {
    p0: from.at,
    c1: { x: from.at.x + from.normal.x * k, y: from.at.y + from.normal.y * k },
    c2: { x: to.at.x + to.normal.x * k, y: to.at.y + to.normal.y * k },
    p1: to.at,
  };
}

/** A curve as a polyline, `per` points per cubic. */
export function sampleCurve(curve: readonly Cubic[], per = 12): Vec2[] {
  const out: Vec2[] = [];
  curve.forEach((c, i) => {
    for (let s = i === 0 ? 0 : 1; s <= per; s++) {
      const t = s / per;
      const u = 1 - t;
      const a = u * u * u;
      const b = 3 * u * u * t;
      const d = 3 * u * t * t;
      const e = t * t * t;
      out.push({
        x: a * c.p0.x + b * c.c1.x + d * c.c2.x + e * c.p1.x,
        y: a * c.p0.y + b * c.c1.y + d * c.c2.y + e * c.p1.y,
      });
    }
  });
  return out;
}

/** The point halfway along a polyline, and its length. */
export function polylineMiddle(pts: readonly Vec2[]): { at: Vec2; length: number } {
  let length = 0;
  for (let k = 1; k < pts.length; k++)
    length += Math.hypot(
      (pts[k] as Vec2).x - (pts[k - 1] as Vec2).x,
      (pts[k] as Vec2).y - (pts[k - 1] as Vec2).y,
    );
  let left = length / 2;
  for (let k = 1; k < pts.length; k++) {
    const u = pts[k - 1] as Vec2;
    const v = pts[k] as Vec2;
    const d = Math.hypot(v.x - u.x, v.y - u.y);
    if (d >= left && d > 0)
      return {
        at: { x: u.x + ((v.x - u.x) * left) / d, y: u.y + ((v.y - u.y) * left) / d },
        length,
      };
    left -= d;
  }
  return { at: pts[0] ?? { x: 0, y: 0 }, length };
}

/** `n` points evenly along a polyline by arc length, for easing one route into another. */
export function resample(pts: readonly Vec2[], n: number): Vec2[] {
  if (pts.length === 0) return [];
  const cum = [0];
  for (let k = 1; k < pts.length; k++)
    cum.push(
      (cum[k - 1] as number) +
        Math.hypot(
          (pts[k] as Vec2).x - (pts[k - 1] as Vec2).x,
          (pts[k] as Vec2).y - (pts[k - 1] as Vec2).y,
        ),
    );
  const total = cum[cum.length - 1] as number;
  const out: Vec2[] = [];
  let k = 1;
  for (let s = 0; s < n; s++) {
    const want = (total * s) / (n - 1);
    while (k < pts.length - 1 && (cum[k] as number) < want) k++;
    const a = pts[k - 1] as Vec2;
    const b = pts[Math.min(k, pts.length - 1)] as Vec2;
    const span = (cum[k] as number) - (cum[k - 1] as number);
    const t = span > 0 ? (want - (cum[k - 1] as number)) / span : 0;
    out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  }
  return out;
}
