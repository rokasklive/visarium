/**
 * Links on the board (spec: canvas/links; design D9): where each end is, the
 * line between them, and finding the link under the pointer.
 *
 * All geometry is world units. An anchor is a whole item or one named element
 * inside it (a diagram element, a note passage, a checklist task); its box is the axis-aligned bounds of that area as the item
 * is placed now (rotated items get the bounds of their rotated box).
 */

import {
  type Anchor,
  type CanvasItem,
  type CanvasItemContent,
  type CoarseRoute,
  curveOf,
  directCubic,
  type ItemId,
  isDataLink,
  type Link,
  type LinkId,
  type LinkType,
  polylineMiddle,
  ports as portsOf,
  type Rect,
  type RoutedLink,
  type RouteRequest,
  resample,
  routeAll,
  SEMANTIC_LINK_TYPES,
  sampleCurve,
  type Transform,
  type Vec2,
} from '@visarium/canvas-core';
import { localToWorld, toLayout, worldToLocal } from './interact';
import type { Block, Layout, LocalRect } from './layout';
import { drawnHeight, type ObjectView } from './store';

/** The type a dragged link starts with, from what it is dragged from (spec). */
export function defaultLinkType(source: CanvasItemContent): LinkType {
  if (source.kind === 'checklist') return 'implements';
  if (source.kind === 'diagram') return 'depends-on';
  return 'describes';
}

/**
 * The next type when a selected link's label is clicked: around the semantic
 * types only. A data link keeps its type; its label picks a view instead
 * (canvas/links).
 */
export function nextLinkType(t: LinkType): LinkType {
  if (isDataLink(t)) return t;
  const i = SEMANTIC_LINK_TYPES.indexOf(t);
  return SEMANTIC_LINK_TYPES[(i + 1) % SEMANTIC_LINK_TYPES.length] as LinkType;
}

/**
 * The views each kind offers (canvas/item-views), in the order a `feeds` link
 * cycles them. Kept equal to `server/src/views.rs::offered`, except that an app
 * offers its outputs first: what another app usually reads from it.
 */
const VIEWS: Record<string, readonly string[]> = {
  note: ['text', 'markdown', 'frontmatter', 'tables'],
  diagram: ['text', 'graph'],
  checklist: ['text', 'tasks'],
  image: ['text', 'asset'],
  app: ['outputs', 'text'],
};

export function viewsOf(content: CanvasItemContent): readonly string[] {
  return VIEWS[content.kind] ?? [];
}

/**
 * The data link a drag makes, when it makes one (canvas/links): anything onto
 * an app feeds it its first view; an app onto a checklist may update it.
 */
export function dataLinkFor(
  source: CanvasItem,
  target: CanvasItem,
): { linkType: 'feeds'; view: string } | { linkType: 'updates' } | undefined {
  const view = viewsOf(source.content)[0];
  if (target.content.kind === 'app' && view) return { linkType: 'feeds', view };
  if (source.content.kind === 'app' && target.content.kind === 'checklist')
    return { linkType: 'updates' };
  return undefined;
}

/** The view after this one, for a click on a `feeds` link's label. */
export function nextView(content: CanvasItemContent, view: string): string {
  const views = viewsOf(content);
  return views[(views.indexOf(view) + 1) % views.length] ?? view;
}

/**
 * What a link's label says: its type, and for `feeds` what it carries — the
 * view, the field within it, and the input name when one was given
 * (`feeds · frontmatter.age → age`).
 */
export function linkLabel(link: Link): string {
  if (link.linkType !== 'feeds' || !link.view) return link.linkType;
  const field = link.path ? `${link.view}.${link.path}` : link.view;
  return `feeds · ${field}${link.name ? ` → ${link.name}` : ''}`;
}

/** Unit names a program writes in lower case, as people write them. */
const UNITS: Record<string, string> = { kwh: 'kWh', wh: 'Wh', kw: 'kW', mwh: 'MWh', ah: 'Ah' };

/** A program's name for a value, in words: `battery_kwh` → "Battery kWh", `loadWh` → "Load Wh". */
export function humanize(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_.-]+/)
    .filter(Boolean);
  return words
    .map((w, k) => {
      const unit = UNITS[w.toLowerCase()];
      if (unit) return unit;
      if (w.length > 1 && w === w.toUpperCase()) return w; // an acronym stays one
      return k === 0 ? w[0]?.toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase();
    })
    .join(' ');
}

/**
 * What a link says in focus, for people: "depends on", or for a data link what
 * it carries into which input — "Load Wh → kWh". `linkLabel` keeps the wiring.
 */
export function linkPhrase(link: Link): string {
  if (link.linkType !== 'feeds' || !link.view) return link.linkType.replace('-', ' ');
  const what = humanize(link.path ?? link.view);
  const into = link.name ? humanize(link.name) : '';
  return into && into !== what ? `${what} → ${into}` : what;
}

/** What a data link's tag says at rest: the input it fills, in words. */
export function linkTag(link: Link): string {
  return humanize(link.name ?? link.view ?? '');
}

/**
 * Each linking item's colour from `palette`, by the order the items' ids sort
 * in: ids are time-ordered, so a new source takes the next colour and the
 * others keep theirs.
 * ponytail: a seventh source repeats the first's colour; pick by neighbours
 * (graph colouring) if repeats land side by side on real boards.
 */
export function sourceColours(
  links: Iterable<Link>,
  palette: readonly string[],
): Map<ItemId, string> {
  const ids = [...new Set([...links].map((l) => l.from.itemId))].sort();
  return new Map(ids.map((id, k) => [id, palette[k % palette.length] as string]));
}

/** The smallest named element of a diagram under a layout-unit point. */
export function elementAt(layout: Layout, point: Vec2): string | undefined {
  let best: { name: string; area: number } | undefined;
  for (const [name, r] of layout.elements) {
    const inside =
      point.x >= r.x && point.x <= r.x + r.width && point.y >= r.y && point.y <= r.y + r.height;
    const area = r.width * r.height;
    if (inside && (!best || area < best.area)) best = { name, area };
  }
  return best?.name;
}

/** The anchor at a world point on an item: one of its elements, or the whole item. */
export function anchorAt(item: CanvasItem, view: ObjectView | undefined, world: Vec2): Anchor {
  // A diagram's elements, a note's named passages (canvas/text-anchors), a checklist's tasks.
  const kind = item.content.kind;
  if ((kind !== 'diagram' && kind !== 'note' && kind !== 'checklist') || !view)
    return { itemId: item.id, element: null };
  if (item.content.kind === 'note') {
    // A passage, by name; the note's opening heading is its title, and a link
    // from or to the title is a link to the whole note.
    const block = blockAt(item, view, world);
    return { itemId: item.id, element: block && !isTitle(block) ? (block.name ?? null) : null };
  }
  const local = worldToLocal(item.transform, world);
  return {
    itemId: item.id,
    element: elementAt(view.layout, toLayout(item, view.layout, local)) ?? null,
  };
}

/** A note's opening heading: its title, which stands for the whole note. */
export function isTitle(block: Block): boolean {
  return block.index === 0 && block.heading === true;
}

/** The passage of a note under a world point, named or not (canvas/text-anchors). */
export function blockAt(
  item: CanvasItem,
  view: ObjectView | undefined,
  world: Vec2,
): Block | undefined {
  if (item.content.kind !== 'note' || !view?.layout.blocks) return undefined;
  const p = toLayout(item, view.layout, worldToLocal(item.transform, world));
  return view.layout.blocks.find(
    ({ rect: r }) => p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height,
  );
}

/** A layout-unit rectangle of an item, as world bounds where the item is now. */
export function layoutBox(t: Transform, view: ObjectView, r: LocalRect): Rect {
  const k = t.width / view.layout.width;
  return boundsOf(t, { x: r.x * k, y: r.y * k, width: r.width * k, height: r.height * k });
}

/** Whether a world point is on an item as it is drawn (objects at their drawn height). */
export function contains(item: CanvasItem, view: ObjectView | undefined, world: Vec2): boolean {
  const local = worldToLocal(item.transform, world);
  const h = view ? drawnHeight(item, view.layout) : item.transform.height;
  return local.x >= 0 && local.x <= item.transform.width && local.y >= 0 && local.y <= h;
}

export interface AnchorBox {
  readonly box: Rect;
  /** The anchor names an element its diagram's source no longer declares. */
  readonly broken: boolean;
}

/**
 * Where an anchor is. `t` is the item's transform now: the document's, or the
 * live node's while it is being dragged, so a line follows a moving item.
 */
export function anchorBox(
  item: CanvasItem,
  view: ObjectView | undefined,
  element: string | null | undefined,
  t: Transform,
): AnchorBox {
  const height = view ? drawnHeight(item, view.layout) : t.height;
  const whole: LocalRect = { x: 0, y: 0, width: t.width, height };
  if (!element) {
    // A short note in a wide box: attach to its text, not to empty space.
    const ink = view?.layout.ink;
    if (!ink) return { box: boundsOf(t, whole), broken: false };
    const k = t.width / view.layout.width;
    return {
      box: boundsOf(t, {
        x: ink.x * k,
        y: ink.y * k,
        width: ink.width * k,
        height: ink.height * k,
      }),
      broken: false,
    };
  }
  const r = view?.layout.elements.get(element);
  if (!view || !r) {
    // Unknown until laid out; once laid out and absent, broken (spec). Either
    // way the line attaches to the item as a whole.
    return { box: boundsOf(t, whole), broken: view !== undefined };
  }
  const k = t.width / view.layout.width;
  return {
    box: boundsOf(t, { x: r.x * k, y: r.y * k, width: r.width * k, height: r.height * k }),
    broken: false,
  };
}

function boundsOf(t: Transform, r: LocalRect): Rect {
  const corners = [
    { x: r.x, y: r.y },
    { x: r.x + r.width, y: r.y },
    { x: r.x, y: r.y + r.height },
    { x: r.x + r.width, y: r.y + r.height },
  ].map((p) => localToWorld(t, p));
  return {
    minX: Math.min(...corners.map((p) => p.x)),
    minY: Math.min(...corners.map((p) => p.y)),
    maxX: Math.max(...corners.map((p) => p.x)),
    maxY: Math.max(...corners.map((p) => p.y)),
  };
}

/**
 * The two nearest points of two boxes (canvas/link-geometry). Per axis: where
 * the boxes' extents overlap, both ends take the middle of the overlap, so the
 * line runs straight across; otherwise each end takes its own facing edge. A
 * note above a tall sequence-diagram lifeline so lands on the lifeline's head,
 * not partway down it through the drawing.
 */
export function nearestPoints(a: Rect, b: Rect): Segment {
  const axis = (a0: number, a1: number, b0: number, b1: number): [number, number] => {
    const lo = Math.max(a0, b0);
    const hi = Math.min(a1, b1);
    if (lo <= hi) return [(lo + hi) / 2, (lo + hi) / 2];
    return a1 < b0 ? [a1, b0] : [a0, b1];
  };
  const [ax, bx] = axis(a.minX, a.maxX, b.minX, b.maxX);
  const [ay, by] = axis(a.minY, a.maxY, b.minY, b.maxY);
  return { from: { x: ax, y: ay }, to: { x: bx, y: by } };
}

/**
 * Like nearestPoints, but the origin sits at the middle of the source's facing
 * edge: the edge across the gap, or across the wider gap when the boxes are
 * apart on both axes. The target end is unchanged. Overlapping boxes have no
 * facing edge and keep nearestPoints.
 */
export function linkPoints(a: Rect, b: Rect): Segment {
  const s = nearestPoints(a, b);
  const gapX = Math.max(b.minX - a.maxX, a.minX - b.maxX);
  const gapY = Math.max(b.minY - a.maxY, a.minY - b.maxY);
  if (gapX <= 0 && gapY <= 0) return s;
  // s.from already lies on the facing edge; slide it to that edge's middle.
  const from =
    gapY >= gapX
      ? { x: (a.minX + a.maxX) / 2, y: s.from.y }
      : { x: s.from.x, y: (a.minY + a.maxY) / 2 };
  return { from, to: s.to };
}

export interface Segment {
  readonly from: Vec2;
  readonly to: Vec2;
}

/** Nearest point to nearest point, each end a few screen pixels off its box. */
export function segmentBetween(from: Rect, to: Rect, zoom: number): Segment {
  const s = linkPoints(from, to);
  const dx = s.to.x - s.from.x;
  const dy = s.to.y - s.from.y;
  const len = Math.hypot(dx, dy);
  if (len === 0) return s;
  const off = (pad: number) => Math.min(pad / zoom, len / 3) / len;
  const a = off(4);
  const b = off(6);
  return {
    from: { x: s.from.x + dx * a, y: s.from.y + dy * a },
    to: { x: s.to.x - dx * b, y: s.to.y - dy * b },
  };
}

export function distanceToSegment(p: Vec2, s: Segment): number {
  const dx = s.to.x - s.from.x;
  const dy = s.to.y - s.from.y;
  const len2 = dx * dx + dy * dy;
  const t =
    len2 === 0
      ? 0
      : Math.max(0, Math.min(1, ((p.x - s.from.x) * dx + (p.y - s.from.y) * dy) / len2));
  return Math.hypot(p.x - (s.from.x + t * dx), p.y - (s.from.y + t * dy));
}

export const midpoint = (s: Segment): Vec2 => ({
  x: (s.from.x + s.to.x) / 2,
  y: (s.from.y + s.to.y) / 2,
});

/**
 * One drawn line, ready to draw and to hit-test: a link, or, at rest, every
 * link from one item to another as one line (`count` > 1, `link` the first).
 */
export interface DrawnLink {
  readonly link: Link;
  /** Where it starts and ends (the path's first and last points). */
  readonly segment: Segment;
  /** Its route as drawn, a polyline in world units (canvas/link-routing). */
  readonly path: readonly Vec2[];
  readonly from: AnchorBox;
  readonly to: AnchorBox;
  /** How many links this line stands for; 1 for a fanned-out or single link. */
  readonly count: number;
  readonly faded: boolean;
  /** Its type label is shown: it touches what is hovered or selected. */
  readonly labelled: boolean;
}

/** Every link from one item to another, direction kept (canvas/links). */
export interface LinkGroup {
  readonly from: ItemId;
  readonly to: ItemId;
  readonly links: readonly Link[];
}

/**
 * Links grouped by `(from item, to item)`: elements, passages and tasks fold
 * into their item. In the order the first of each group comes.
 */
export function groupLinks(links: Iterable<Link>): LinkGroup[] {
  const groups = new Map<string, { from: ItemId; to: ItemId; links: Link[] }>();
  for (const link of links) {
    const key = `${link.from.itemId}>${link.to.itemId}`;
    const group = groups.get(key);
    if (group) group.links.push(link);
    else groups.set(key, { from: link.from.itemId, to: link.to.itemId, links: [link] });
  }
  return [...groups.values()];
}

/** What is hovered or selected: the items and links that bring links forward. */
export interface LinkFocus {
  readonly items: ReadonlySet<ItemId>;
  readonly links: ReadonlySet<LinkId>;
}

export interface GroupDrawing {
  /** Drawn as its separate links, each to its own anchor; else one line between the items. */
  readonly fanned: boolean;
  /** Its links are labelled: it touches the focus. */
  readonly labelled: boolean;
  readonly strength: 'full' | 'faded' | 'hidden';
}

/**
 * How a group is drawn. At rest a group of more than one is one line; one
 * that touches the focus fans out, labelled, and everything else fades. With
 * links on focus only, what does not touch the focus is not drawn at all.
 */
export function groupDrawing(g: LinkGroup, focus: LinkFocus, onFocusOnly = false): GroupDrawing {
  const touches =
    focus.items.has(g.from) || focus.items.has(g.to) || g.links.some((l) => focus.links.has(l.id));
  const resting = focus.items.size === 0 && focus.links.size === 0;
  return {
    fanned: touches || g.links.length === 1,
    labelled: touches,
    strength: touches ? 'full' : onFocusOnly ? 'hidden' : resting ? 'full' : 'faded',
  };
}

/** How many links each item has, in and out, for the counts shown with links on focus only. */
export function linkCounts(links: Iterable<Link>): Map<ItemId, number> {
  const counts = new Map<ItemId, number>();
  for (const l of links) {
    counts.set(l.from.itemId, (counts.get(l.from.itemId) ?? 0) + 1);
    counts.set(l.to.itemId, (counts.get(l.to.itemId) ?? 0) + 1);
  }
  return counts;
}

/** The link nearest a world point, within `slop` world units of its line. */
export function linkNear(
  links: readonly DrawnLink[],
  p: Vec2,
  slop: number,
): DrawnLink | undefined {
  let best: { d: DrawnLink; distance: number } | undefined;
  for (const d of links) {
    const distance = distanceToPath(p, d.path);
    if (distance <= slop && (!best || distance < best.distance)) best = { d, distance };
  }
  return best?.d;
}

/** The type label's box at a link's midpoint, for a click that cycles it. */
export function labelBox(d: DrawnLink, zoom: number, text = linkPhrase(d.link)): Rect {
  const m = polylineMiddle(d.path).at;
  const w = (text.length * 7 + 14) / zoom;
  const h = 18 / zoom;
  // A tag on the cable: centred on the line, which it interrupts.
  return { minX: m.x - w / 2, minY: m.y - h / 2, maxX: m.x + w / 2, maxY: m.y + h / 2 };
}

/** Distance from a point to a polyline. */
export function distanceToPath(p: Vec2, path: readonly Vec2[]): number {
  if (path.length === 1) return Math.hypot(p.x - (path[0] as Vec2).x, p.y - (path[0] as Vec2).y);
  let best = Number.POSITIVE_INFINITY;
  for (let k = 1; k < path.length; k++)
    best = Math.min(best, distanceToSegment(p, { from: path[k - 1] as Vec2, to: path[k] as Vec2 }));
  return best;
}

/** How long a changed route takes to ease into its new path, ms. */
export const ROUTE_EASE_MS = 180;
/** Screen pixels between lanes of links sharing a gap. */
const LANE_PX = 9;
/** Screen pixels each end keeps off its box: the source's, the target's (room for the arrowhead). */
const PAD_FROM = 4;
const PAD_TO = 6;

/**
 * The board's link routes (canvas/link-routing): routed together, kept while
 * nothing they depend on changes, rerouted only where a change reaches, and
 * eased from their old path into their new one.
 */
export class LinkRoutes {
  #key = '';
  #coarse = new Map<string, CoarseRoute>();
  #linkKeys = new Map<string, string>();
  #routes = new Map<string, RoutedLink>();
  #zoom = 0;
  #paths = new Map<string, Vec2[]>();
  #ease = new Map<string, { from: Vec2[]; start: number }>();

  /**
   * Route `reqs` among `obstacles`. `version` counts the document's changes:
   * while it and the links' ends stay the same, the obstacles are not even
   * gathered (a pan or a zoom costs nothing here).
   */
  update(
    reqs: readonly RouteRequest[],
    gather: () => readonly Rect[],
    now: number,
    version: number,
  ): void {
    const key = `${version}|${reqs.map((r) => `${r.id}:${rk(r.from)}>${rk(r.to)}`).join(';')}`;
    if (key === this.#key) return;
    this.#key = key;
    const obstacles = gather();
    const keep = new Map<string, CoarseRoute>();
    const keys = new Map<string, string>();
    for (const r of reqs) {
      const k = linkKey(r, obstacles);
      keys.set(r.id, k);
      const old = this.#coarse.get(r.id);
      if (old && this.#linkKeys.get(r.id) === k) keep.set(r.id, old);
    }
    const before = this.#paths;
    const { routes, coarse } = routeAll(reqs, obstacles, keep);
    this.#coarse = coarse;
    this.#linkKeys = keys;
    this.#routes = routes;
    this.#paths = new Map();
    // A route that changed eases from where it was drawn.
    for (const [id, old] of before) {
      const next = this.#path(id);
      if (next && !samePath(old, next))
        this.#ease.set(id, { from: resample(this.#drawn(id, old, now), 32), start: now });
    }
  }

  /** A routed link's path as drawn at `zoom` and time `now`, or undefined if not routed. */
  path(id: string, zoom: number, now: number): Vec2[] | undefined {
    if (zoom !== this.#zoom) {
      this.#zoom = zoom;
      this.#paths = new Map();
    }
    const p = this.#path(id);
    return p ? this.#drawn(id, p, now) : undefined;
  }

  /** Whether some route is still easing: draw again next frame. */
  easing(now: number): boolean {
    for (const [id, e] of this.#ease) if (now - e.start >= ROUTE_EASE_MS) this.#ease.delete(id);
    return this.#ease.size > 0;
  }

  #path(id: string): Vec2[] | undefined {
    const cached = this.#paths.get(id);
    if (cached) return cached;
    const r = this.#routes.get(id);
    if (!r || this.#zoom === 0) return undefined;
    const p = padEnds(sampleCurve(curveOf(r, LANE_PX / this.#zoom)), r, this.#zoom);
    this.#paths.set(id, p);
    return p;
  }

  #drawn(id: string, p: Vec2[], now: number): Vec2[] {
    const e = this.#ease.get(id);
    if (!e) return p;
    const t = Math.min(1, (now - e.start) / ROUTE_EASE_MS);
    if (t >= 1) return p;
    const k = t * t * (3 - 2 * t);
    const n = e.from.length;
    const to = resample(p, n);
    return e.from.map((a, i) => {
      const b = to[i] as Vec2;
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
    });
  }
}

/** A link of a dragged item: one gentle curve between its live boxes, not routed until the drop. */
export function dragPath(from: Rect, to: Rect, zoom: number): Vec2[] {
  const p = portsOf(from, to);
  const pts = p.overlap ? [p.from.at, p.to.at] : sampleCurve([directCubic(p.from, p.to)]);
  return padEnds(pts, { ports: p }, zoom);
}

/** Each end a few screen pixels off its box, along its side's normal. */
function padEnds(pts: Vec2[], r: { ports: RoutedLink['ports'] }, zoom: number): Vec2[] {
  if (pts.length < 2) return pts;
  const out = pts.slice();
  const { from, to } = r.ports;
  const a = out[0] as Vec2;
  const b = out[out.length - 1] as Vec2;
  if (r.ports.overlap) return out;
  // Samples inside the padding would turn the end back on itself.
  const off = (p: Vec2, q: Vec2, n: Vec2) => (p.x - q.x) * n.x + (p.y - q.y) * n.y;
  while (out.length > 2 && off(out[out.length - 2] as Vec2, b, to.normal) < PAD_TO / zoom)
    out.splice(out.length - 2, 1);
  while (out.length > 2 && off(out[1] as Vec2, a, from.normal) < PAD_FROM / zoom) out.splice(1, 1);
  out[0] = {
    x: a.x + (from.normal.x * PAD_FROM) / zoom,
    y: a.y + (from.normal.y * PAD_FROM) / zoom,
  };
  out[out.length - 1] = {
    x: b.x + (to.normal.x * PAD_TO) / zoom,
    y: b.y + (to.normal.y * PAD_TO) / zoom,
  };
  return out;
}

const rk = (r: Rect) => `${r.minX},${r.minY},${r.maxX},${r.maxY}`;

/** What one link's route depends on: its ends and the items within its search window. */
function linkKey(r: RouteRequest, obstacles: readonly Rect[]): string {
  const m = 6 * 24;
  const w = {
    minX: Math.min(r.from.minX, r.to.minX) - m,
    minY: Math.min(r.from.minY, r.to.minY) - m,
    maxX: Math.max(r.from.maxX, r.to.maxX) + m,
    maxY: Math.max(r.from.maxY, r.to.maxY) + m,
  };
  const near = obstacles.filter(
    (o) => o.maxX > w.minX && o.minX < w.maxX && o.maxY > w.minY && o.minY < w.maxY,
  );
  return `${rk(r.from)}>${rk(r.to)}|${near.map(rk).join(';')}`;
}

function samePath(a: readonly Vec2[], b: readonly Vec2[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (p, i) => Math.abs(p.x - (b[i] as Vec2).x) < 0.5 && Math.abs(p.y - (b[i] as Vec2).y) < 0.5,
    )
  );
}

/**
 * An app's chain (canvas/links): every link that feeds it, directly or through
 * other apps, and every link it feeds or updates, directly or through other
 * apps, with the items they reach.
 */
export function chainOf(
  links: Iterable<Link>,
  start: ItemId,
  isApp: (id: ItemId) => boolean,
): { links: Set<LinkId>; items: Set<ItemId> } {
  const all = [...links];
  const out = { links: new Set<LinkId>(), items: new Set<ItemId>([start]) };
  const walk = (down: boolean) => {
    const seen = new Set<ItemId>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const at = queue.shift() as ItemId;
      for (const l of all) {
        const here = down ? l.from.itemId : l.to.itemId;
        const there = down ? l.to.itemId : l.from.itemId;
        const flows = l.linkType === 'feeds' || (down && l.linkType === 'updates');
        if (here !== at || !flows) continue;
        out.links.add(l.id);
        out.items.add(there);
        if (!seen.has(there) && isApp(there)) {
          seen.add(there);
          queue.push(there);
        }
      }
    }
  };
  walk(false);
  walk(true);
  return out;
}

/**
 * Where a data link's input tag goes (canvas/links): beside the arrowhead,
 * back along the line where it enters its target; its box, for keeping tags
 * on one side apart.
 */
export function tagAt(
  path: readonly Vec2[],
  text: string,
  zoom: number,
): { x: number; y: number; align: 'left' | 'right'; rect: Rect } | undefined {
  const tip = path[path.length - 1];
  const back = path[path.length - 2];
  if (!tip || !back || !text) return undefined;
  const w = (text.length * 6.6 + 12) / zoom;
  const h = 16 / zoom;
  const off = 14 / zoom;
  const dx = tip.x - back.x;
  const dy = tip.y - back.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    // In from the side: on the line's far side of the arrowhead, just above it.
    const right = dx < 0;
    const x = tip.x + (right ? off : -off);
    const y = tip.y - h / 2 - 2 / zoom;
    const minX = right ? x : x - w;
    return {
      x,
      y,
      align: right ? 'left' : 'right',
      rect: { minX, minY: y - h / 2, maxX: minX + w, maxY: y + h / 2 },
    };
  }
  // In from above or below: beside the line, back from the arrowhead.
  const x = tip.x + 4 / zoom;
  const y = tip.y + (dy > 0 ? -off : off);
  return { x, y, align: 'left', rect: { minX: x, minY: y - h / 2, maxX: x + w, maxY: y + h / 2 } };
}
