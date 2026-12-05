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
  type Cubic,
  curveOf,
  directCubic,
  type ItemId,
  isDataLink,
  type Link,
  type LinkId,
  type LinkType,
  type Port,
  type Ports,
  polylineMiddle,
  ports as portsOf,
  type Rect,
  ROUTE_CELL,
  type RoutedLink,
  type RouteRequest,
  type RouteResult,
  resample,
  routeAllSteps,
  SEMANTIC_LINK_TYPES,
  sampleCurve,
  spreadPorts,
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
      box: boundsOf(
        t,
        folded(height, {
          x: ink.x * k,
          y: ink.y * k,
          width: ink.width * k,
          height: ink.height * k,
        }),
      ),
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
    box: boundsOf(
      t,
      folded(height, { x: r.x * k, y: r.y * k, width: r.width * k, height: r.height * k }),
    ),
    broken: false,
  };
}

/** Clamped to a folded card: a passage below the fold is reached at the fold. */
function folded(height: number, r: LocalRect): LocalRect {
  const y = Math.min(r.y, height - FOLD_EDGE);
  return { ...r, y, height: Math.max(0, Math.min(r.height, height - y)) };
}
/** How deep into the fold a link to a hidden passage lands. */
const FOLD_EDGE = 12;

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

/** Screen pixels from a link at which the pointer still means it, over empty board. */
export const LINK_REACH_PX = 14;
/** Screen pixels another link must be closer by to take the pointer from the one it is on. */
export const LINK_STICK_PX = 6;

/**
 * The link the pointer means, of those within `reach` of `p`: the nearest,
 * except that `current` keeps it while no other is closer by more than
 * `stick`, so between two close links the highlight and label do not flicker.
 */
export function linkInReach(
  links: readonly DrawnLink[],
  p: Vec2,
  reach: number,
  stick: number,
  current?: LinkId | null,
): DrawnLink | undefined {
  let best: { d: DrawnLink; distance: number } | undefined;
  let mine: { d: DrawnLink; distance: number } | undefined;
  for (const d of links) {
    const distance = distanceToPath(p, d.path);
    if (distance > reach) continue;
    if (!best || distance < best.distance) best = { d, distance };
    if (d.count === 1 && d.link.id === current) mine = { d, distance };
  }
  return mine && best && mine.distance <= best.distance + stick ? mine.d : best?.d;
}

/** How far along a polyline, 0 to 1 by length, its nearest point to `p` lies. */
export function fractionNear(path: readonly Vec2[], p: Vec2): number {
  let walked = 0;
  let best = { distance: Number.POSITIVE_INFINITY, at: 0 };
  for (let k = 1; k < path.length; k++) {
    const a = path[k - 1] as Vec2;
    const b = path[k] as Vec2;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    const t =
      len === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len ** 2));
    const distance = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
    if (distance < best.distance) best = { distance, at: walked + t * len };
    walked += len;
  }
  return walked === 0 ? 0.5 : best.at / walked;
}

/** The point `t` of the way along a polyline, by length. */
export function pointAlong(path: readonly Vec2[], t: number): Vec2 {
  let total = 0;
  for (let k = 1; k < path.length; k++)
    total += Math.hypot(
      (path[k] as Vec2).x - (path[k - 1] as Vec2).x,
      (path[k] as Vec2).y - (path[k - 1] as Vec2).y,
    );
  let left = total * Math.max(0, Math.min(1, t));
  for (let k = 1; k < path.length; k++) {
    const a = path[k - 1] as Vec2;
    const b = path[k] as Vec2;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (left <= len && len > 0)
      return { x: a.x + ((b.x - a.x) * left) / len, y: a.y + ((b.y - a.y) * left) / len };
    left -= len;
  }
  return (path[path.length - 1] ?? { x: 0, y: 0 }) as Vec2;
}

/**
 * The label's box on a link, for drawing it and for a click on it: halfway
 * along, or `t` of the way where the pointer brought it (canvas/links).
 */
export function labelBox(d: DrawnLink, zoom: number, text = linkPhrase(d.link), t?: number): Rect {
  const m = t === undefined ? polylineMiddle(d.path).at : pointAlong(d.path, t);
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

/** How long a changed route takes to settle into its new path, ms. */
export const ROUTE_EASE_MS = 420;

/**
 * A spring's step response at `t` of ROUTE_EASE_MS: 0 to 1, overshooting a
 * little and settling, so a route lands with some weight rather than gliding.
 */
export function settle(t: number): number {
  if (t >= 1) return 1;
  const s = (t * ROUTE_EASE_MS) / 1000;
  const w = 17;
  const z = 0.62;
  const wd = w * Math.sqrt(1 - z * z);
  return 1 - Math.exp(-z * w * s) * (Math.cos(wd * s) + ((z * w) / wd) * Math.sin(wd * s));
}

/**
 * Values that move like things with weight (canvas/link-motion): each one a
 * spring chasing its target, stepped once per drawn frame. `still` snaps every
 * value to its target, for people who asked their system for less motion.
 */
export class Springs {
  #m = new Map<string, { x: number; v: number; seen: number }>();
  #last = 0;
  #frame = 0;
  #dt = 0;
  /** Some value has not reached its target yet: draw again next frame. */
  moving = false;
  constructor(readonly still = false) {}

  /** Start a frame at `now`, ms. */
  frame(now: number): void {
    this.#dt = this.#last === 0 ? 0 : Math.min(1 / 30, Math.max(0, (now - this.#last) / 1000));
    this.#last = now;
    this.#frame++;
    this.moving = false;
    // Values no frame has asked for in a while are let go.
    if (this.#frame % 120 === 0)
      for (const [k, e] of this.#m) if (this.#frame - e.seen > 60) this.#m.delete(k);
  }

  /**
   * `key`'s value this frame, chasing `target` with `stiffness` and `damping`
   * (critically damped at damping = 2√stiffness; less sways). A new key starts
   * at `from`, else at its target.
   */
  get(key: string, target: number, stiffness = 260, damping = 32, from = target): number {
    if (this.still) return target;
    let e = this.#m.get(key);
    if (!e) {
      e = { x: from, v: 0, seen: this.#frame };
      this.#m.set(key, e);
    }
    e.seen = this.#frame;
    const dt = this.#dt;
    // Semi-implicit Euler, in two half steps so a stiff spring stays stable.
    for (let k = 0; k < 2; k++) {
      e.v += (stiffness * (target - e.x) - damping * e.v) * (dt / 2);
      e.x += e.v * (dt / 2);
    }
    const scale = Math.max(1, Math.abs(target));
    if (Math.abs(target - e.x) < 1e-3 * scale && Math.abs(e.v) < 1e-2 * scale) {
      e.x = target;
      e.v = 0;
    } else this.moving = true;
    return e.x;
  }
}
/** Screen pixels between lanes of links sharing a gap. */
const LANE_PX = 9;
/** Screen pixels each end keeps off its box: the source's, the target's (room for the arrowhead). */
const PAD_FROM = 4;
const PAD_TO = 6;

/** Zoom steps per doubling that link curves are built for (`path`). */
const ZOOM_STEPS = 8;

/** Routing time per frame: a board's first routing is spread over frames. */
const ROUTE_SLICE_MS = 8;

interface RouteJob {
  readonly steps: Generator<ReadonlyMap<string, CoarseRoute>, RouteResult, void>;
  /** Coarse routes found so far: kept if the job is replaced. */
  partial: ReadonlyMap<string, CoarseRoute>;
  readonly keys: ReadonlyMap<string, string>;
  /** The latest ends, which may have moved within their cells since the job began. */
  placed: ReadonlyMap<string, Ports>;
}

/**
 * The board's link routes (canvas/link-routing): routed together, kept while
 * nothing they depend on changes, rerouted only where a change reaches, and
 * eased from their old path into their new one.
 */
export class LinkRoutes {
  #key = '';
  /** `#key` with every box to the half cell: what the routes themselves depend on. */
  #cellKey = '';
  #coarse = new Map<string, CoarseRoute>();
  #linkKeys = new Map<string, string>();
  #routes = new Map<string, RoutedLink>();
  #zoom = 0;
  #paths = new Map<string, Vec2[]>();
  #ease = new Map<string, { from: Vec2[]; start: number }>();
  /** Paths drawn outside routing (a dragged item's links), last frame: where a drop eases from. */
  #held = new Map<string, Vec2[]>();
  #job: RouteJob | undefined;
  /** Snap instead of easing (reduced motion). */
  still = false;

  /** `path` is what was drawn for `id` this frame while it was not routed. */
  hold(id: string, path: Vec2[]): void {
    this.#held.set(id, path);
  }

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
    if (key === this.#key) {
      this.#pump(now);
      return;
    }
    this.#key = key;
    const placed = spreadPorts(reqs);
    // A card settling into its first layout moves its box a few units without
    // the document changing. While no box crosses a half cell, the grid every
    // route was found on is the same: move the ends, route nothing. Routing
    // under way goes on, and takes the latest ends when it is done.
    const cellKey = `${version}|${reqs.map((r) => `${r.id}:${hk(r.from)}>${hk(r.to)}`).join(';')}`;
    if (cellKey === this.#cellKey) {
      if (this.#job) {
        this.#job.placed = placed;
        this.#pump(now);
        return;
      }
      if (this.#moveEnds(placed)) return;
    }
    this.#cellKey = cellKey;
    const obstacles = gather();
    const keep = new Map<string, CoarseRoute>();
    const keys = new Map<string, string>();
    const job = this.#job;
    for (const r of reqs) {
      const k = linkKey(r, obstacles);
      keys.set(r.id, k);
      // A route the unfinished routing already found counts like a finished one.
      const found = job?.partial.get(r.id);
      const old = found ?? this.#coarse.get(r.id);
      const oldKey = found ? job?.keys.get(r.id) : this.#linkKeys.get(r.id);
      const p = placed.get(r.id);
      if (old && p && oldKey === k && sameCells(old.ports, p)) keep.set(r.id, withEnds(old, p));
    }
    this.#job = { steps: routeAllSteps(reqs, obstacles, keep), partial: keep, keys, placed };
    this.#pump(now);
  }

  /**
   * Route for one slice of this frame. Until the routing is done, the links
   * keep what they had: their old routes, or the curve an unrouted link is
   * drawn as (held, so it eases from there into its route).
   */
  #pump(now: number): void {
    const job = this.#job;
    if (!job) return;
    const end = performance.now() + ROUTE_SLICE_MS;
    for (;;) {
      const s = job.steps.next();
      if (s.done) {
        this.#job = undefined;
        this.#apply(s.value, job.keys, now);
        // Ends that left their cells meanwhile: route again next frame.
        if (!this.#moveEnds(job.placed)) this.#key = this.#cellKey = '';
        return;
      }
      job.partial = s.value;
      if (performance.now() >= end) return;
    }
  }

  #apply({ routes, coarse }: RouteResult, keys: ReadonlyMap<string, string>, now: number): void {
    const before = this.#paths;
    this.#coarse = coarse;
    this.#linkKeys = new Map(keys);
    this.#routes = routes;
    this.#paths = new Map();
    // A route that changed eases from where it was drawn: its old route, or
    // the curve it was drawn as while its item was dragged.
    const was = new Map([...before].map(([id, p]) => [id, this.#drawn(id, p, now)]));
    for (const [id, p] of this.#held) if (routes.has(id)) was.set(id, p);
    this.#held = new Map([...this.#held].filter(([id]) => !routes.has(id)));
    if (this.still) return;
    for (const [id, old] of was) {
      const next = this.#path(id);
      if (next && !samePath(old, next)) this.#ease.set(id, { from: resample(old, 32), start: now });
    }
  }

  /**
   * Put every route's ends on `placed`, if each still leaves and enters the
   * same sides from the same cells; else change nothing and say so.
   */
  #moveEnds(placed: ReadonlyMap<string, Ports>): boolean {
    for (const [id, r] of this.#routes) {
      const p = placed.get(id);
      if (!p || !sameCells(r.ports, p)) return false;
    }
    for (const [id, r] of this.#routes) {
      const p = placed.get(id) as Ports;
      if (samePorts(r.ports, p)) continue;
      this.#routes.set(id, routeWithEnds(r, p));
      const c = this.#coarse.get(id);
      if (c) this.#coarse.set(id, withEnds(c, p));
      this.#paths.delete(id);
    }
    return true;
  }

  /** A routed link's path as drawn at `zoom` and time `now`, or undefined if not routed. */
  path(id: string, zoom: number, now: number): Vec2[] | undefined {
    // Curves are built for the zoom's step (an eighth of a doubling), not the
    // zoom itself: a zoom gesture rebuilds them a few times, not every frame,
    // and lanes and end pads stay within 9% of their size on screen.
    const step = 2 ** (Math.round(Math.log2(zoom) * ZOOM_STEPS) / ZOOM_STEPS);
    if (step !== this.#zoom) {
      this.#zoom = step;
      this.#paths = new Map();
    }
    const p = this.#path(id);
    return p ? this.#drawn(id, p, now) : undefined;
  }

  /** Whether some route is still easing, or still being routed: draw again next frame. */
  easing(now: number): boolean {
    for (const [id, e] of this.#ease) if (now - e.start >= ROUTE_EASE_MS) this.#ease.delete(id);
    return this.#ease.size > 0 || this.#job !== undefined;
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
    const k = settle(t);
    const n = e.from.length;
    const to = resample(p, n);
    return e.from.map((a, i) => {
      const b = to[i] as Vec2;
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
    });
  }
}

/**
 * A link of a dragged item: one curve between its live boxes, not routed until
 * the drop. `bend` may move its two control points (a cable's lag and sag,
 * canvas/link-motion); the ends stay on the boxes.
 */
export function dragPath(from: Rect, to: Rect, zoom: number, bend?: (c: Cubic) => Cubic): Vec2[] {
  const p = portsOf(from, to);
  if (p.overlap) return padEnds([p.from.at, p.to.at], { ports: p }, zoom);
  const c = directCubic(p.from, p.to);
  return padEnds(sampleCurve([bend ? bend(c) : c], 24), { ports: p }, zoom);
}

/** How far a dragged link hangs: this much of its length, at most CABLE_SAG_MAX world units. */
const CABLE_SAG = 0.14;
const CABLE_SAG_MAX = 140;

/**
 * A dragged link as a cable: its control points hang a little below the
 * line between its ends and chase where they should be on a soft spring, so
 * the middle trails a moving end, swings, and settles.
 */
export function cable(springs: Springs, id: string, c: Cubic): Cubic {
  const sag = Math.min(CABLE_SAG_MAX, CABLE_SAG * Math.hypot(c.p1.x - c.p0.x, c.p1.y - c.p0.y));
  const chase = (name: string, at: Vec2): Vec2 => ({
    x: springs.get(`cable:${id}:${name}x`, at.x, 90, 11),
    y: springs.get(`cable:${id}:${name}y`, at.y + sag, 90, 11, at.y),
  });
  return { ...c, c1: chase('c1', c.c1), c2: chase('c2', c.c2) };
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

/**
 * A box to the half cell (ROUTE_CELL / 2, which is also ROUTE_MARGIN): the
 * finest step at which the router's view of it changes. Its cell weights
 * test cell centres, its margins and search window cell edges, and those
 * are half a cell apart.
 */
const hk = (r: Rect) => {
  const h = ROUTE_CELL / 2;
  return `${Math.floor(r.minX / h)},${Math.floor(r.minY / h)},${Math.ceil(r.maxX / h)},${Math.ceil(r.maxY / h)}`;
};

/** The cell a route starts or ends in: one cell out from its port, as routeOne walks it. */
const stubCell = (p: Port) =>
  `${Math.floor((p.at.x + p.normal.x * ROUTE_CELL) / ROUTE_CELL)},${Math.floor((p.at.y + p.normal.y * ROUTE_CELL) / ROUTE_CELL)}`;

/** Whether two sets of ports would be routed alike: same sides, same first and last cells. */
function sameCells(a: Ports, b: Ports): boolean {
  return (
    a.overlap === b.overlap &&
    a.from.normal.x === b.from.normal.x &&
    a.from.normal.y === b.from.normal.y &&
    a.to.normal.x === b.to.normal.x &&
    a.to.normal.y === b.to.normal.y &&
    stubCell(a.from) === stubCell(b.from) &&
    stubCell(a.to) === stubCell(b.to)
  );
}

const samePorts = (a: Ports, b: Ports) =>
  a.from.at.x === b.from.at.x &&
  a.from.at.y === b.from.at.y &&
  a.to.at.x === b.to.at.x &&
  a.to.at.y === b.to.at.y;

/** A coarse route with its ends moved to `p`; its cells stay. */
function withEnds(c: CoarseRoute, p: Ports): CoarseRoute {
  return { ...c, ports: p, points: [p.from.at, ...c.points.slice(1, -1), p.to.at] };
}

/** A finished route with its ends, and the stubs one cell off them, moved to `p`. */
function routeWithEnds(r: RoutedLink, p: Ports): RoutedLink {
  const pts = r.points.slice();
  const n = pts.length;
  pts[0] = p.from.at;
  pts[n - 1] = p.to.at;
  if (!r.direct && n >= 4) {
    const stub = (q: Port) => ({
      x: q.at.x + q.normal.x * ROUTE_CELL,
      y: q.at.y + q.normal.y * ROUTE_CELL,
    });
    pts[1] = stub(p.from);
    pts[n - 2] = stub(p.to);
  }
  return { ...r, ports: p, points: pts };
}

/**
 * What one link's route depends on: its ends and the items within its search
 * window, each to the half cell. Exact ends are not part of it: a kept route
 * takes its new ends (withEnds).
 */
function linkKey(r: RouteRequest, obstacles: readonly Rect[]): string {
  const m = 6 * ROUTE_CELL;
  const w = {
    minX: Math.min(r.from.minX, r.to.minX) - m,
    minY: Math.min(r.from.minY, r.to.minY) - m,
    maxX: Math.max(r.from.maxX, r.to.maxX) + m,
    maxY: Math.max(r.from.maxY, r.to.maxY) + m,
  };
  const near = obstacles.filter(
    (o) => o.maxX > w.minX && o.minX < w.maxX && o.maxY > w.minY && o.minY < w.maxY,
  );
  return `${hk(r.from)}>${hk(r.to)}|${near.map(hk).join(';')}`;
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
