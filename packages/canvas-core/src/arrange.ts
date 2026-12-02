/**
 * Putting a selection in order (canvas/arrange): stacking, alignment,
 * distribution and snapping. Pure functions from a document and a selection
 * to operation bodies, so each act is one `commit` and one undo.
 */
import type { CanvasDocument } from './document';
import { type Rect, rectsIntersect, transformBounds, unionRects } from './geometry';
import type { ItemId } from './ids';
import type { CanvasItem } from './model';
import type { CanvasOperationBody } from './operations';

/** The selected items, bottom of the stack first. */
function byZ(doc: CanvasDocument, ids: Iterable<ItemId>): CanvasItem[] {
  return [...ids]
    .map((id) => doc.item(id))
    .filter((item): item is CanvasItem => item !== undefined)
    .sort((a, b) => a.z - b.z);
}

/** z values that put `items` evenly between `low` and `high`, keeping their order. */
function between(items: readonly CanvasItem[], low: number, high: number): CanvasOperationBody[] {
  const step = (high - low) / (items.length + 1);
  return items.map((item, i) => ({ type: 'item.z', itemId: item.id, z: low + step * (i + 1) }));
}

/**
 * Bring to front or send to back, keeping the selected items' order among
 * themselves. Nothing changes when they are already there.
 */
export function zToEdge(
  doc: CanvasDocument,
  ids: Iterable<ItemId>,
  edge: 'front' | 'back',
): CanvasOperationBody[] {
  const selected = byZ(doc, ids);
  if (selected.length === 0) return [];
  const chosen = new Set(selected.map((item) => item.id));
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const item of doc.items()) {
    if (chosen.has(item.id)) continue;
    min = Math.min(min, item.z);
    max = Math.max(max, item.z);
  }
  if (!Number.isFinite(min)) return [];
  const lowest = selected[0] as CanvasItem;
  const highest = selected.at(-1) as CanvasItem;
  if (edge === 'front' && lowest.z > max) return [];
  if (edge === 'back' && highest.z < min) return [];
  return selected.map((item, i) => ({
    type: 'item.z',
    itemId: item.id,
    z: edge === 'front' ? max + 1 + i : min - selected.length + i,
  }));
}

/**
 * Bring forward or send backward one step: past the nearest unselected item
 * that overlaps the selection, and no further. Nothing changes when no
 * overlapping item is in the way.
 */
export function zStep(
  doc: CanvasDocument,
  ids: Iterable<ItemId>,
  dir: 'forward' | 'backward',
): CanvasOperationBody[] {
  const selected = byZ(doc, ids);
  if (selected.length === 0) return [];
  const chosen = new Set(selected.map((item) => item.id));
  const boxes = selected.map((item) => transformBounds(item.transform));
  const top = (selected.at(-1) as CanvasItem).z;
  const bottom = (selected[0] as CanvasItem).z;

  const others = [...doc.items()].filter((item) => !chosen.has(item.id));
  const overlapping = others.filter((item) => {
    const box = transformBounds(item.transform);
    return boxes.some((b) => rectsIntersect(b, box));
  });

  if (dir === 'forward') {
    const past = overlapping.filter((item) => item.z > top).sort((a, b) => a.z - b.z)[0];
    if (!past) return [];
    const next = others.filter((item) => item.z > past.z).sort((a, b) => a.z - b.z)[0];
    return between(selected, past.z, next ? next.z : past.z + 1);
  }
  const past = overlapping.filter((item) => item.z < bottom).sort((a, b) => b.z - a.z)[0];
  if (!past) return [];
  const next = others.filter((item) => item.z < past.z).sort((a, b) => b.z - a.z)[0];
  return between(selected, next ? next.z : past.z - 1, past.z);
}

/** A thing that moves as one: a whole group, or a single item. */
interface Unit {
  readonly items: readonly CanvasItem[];
  readonly bounds: Rect;
}

function units(doc: CanvasDocument, ids: Iterable<ItemId>): Unit[] {
  const items = byZ(doc, ids);
  const chosen = new Set(items.map((item) => item.id));
  const out: Unit[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const group = item.groupId ? doc.group(item.groupId) : undefined;
    if (group?.memberIds.every((id) => chosen.has(id))) {
      if (seen.has(group.id)) continue;
      seen.add(group.id);
      const members = group.memberIds
        .map((id) => doc.item(id))
        .filter((m): m is CanvasItem => m !== undefined);
      out.push({ items: members, bounds: boundsOf(members) });
    } else {
      out.push({ items: [item], bounds: transformBounds(item.transform) });
    }
  }
  return out;
}

function boundsOf(items: readonly CanvasItem[]): Rect {
  return unionRects(items.map((item) => transformBounds(item.transform))) as Rect;
}

function shift(unit: Unit, dx: number, dy: number): CanvasOperationBody[] {
  if (dx === 0 && dy === 0) return [];
  return unit.items.map((item) => ({
    type: 'item.transform',
    itemId: item.id,
    transform: { ...item.transform, x: item.transform.x + dx, y: item.transform.y + dy },
  }));
}

export type AlignEdge = 'left' | 'centre' | 'right' | 'top' | 'middle' | 'bottom';

/** Line two or more units up against the selection's bounds. */
export function alignSelection(
  doc: CanvasDocument,
  ids: Iterable<ItemId>,
  edge: AlignEdge,
): CanvasOperationBody[] {
  const all = units(doc, ids);
  if (all.length < 2) return [];
  const box = unionRects(all.map((u) => u.bounds)) as Rect;
  return all.flatMap((u) => {
    const b = u.bounds;
    switch (edge) {
      case 'left':
        return shift(u, box.minX - b.minX, 0);
      case 'right':
        return shift(u, box.maxX - b.maxX, 0);
      case 'centre':
        return shift(u, (box.minX + box.maxX) / 2 - (b.minX + b.maxX) / 2, 0);
      case 'top':
        return shift(u, 0, box.minY - b.minY);
      case 'bottom':
        return shift(u, 0, box.maxY - b.maxY);
      case 'middle':
        return shift(u, 0, (box.minY + box.maxY) / 2 - (b.minY + b.maxY) / 2);
      default:
        return [];
    }
  });
}

/** Space three or more units evenly; the outermost two stay where they are. */
export function distributeSelection(
  doc: CanvasDocument,
  ids: Iterable<ItemId>,
  axis: 'x' | 'y',
): CanvasOperationBody[] {
  const all = units(doc, ids);
  if (all.length < 3) return [];
  const lo = (u: Unit) => (axis === 'x' ? u.bounds.minX : u.bounds.minY);
  const size = (u: Unit) =>
    axis === 'x' ? u.bounds.maxX - u.bounds.minX : u.bounds.maxY - u.bounds.minY;
  const sorted = [...all].sort((a, b) => lo(a) - lo(b));
  const first = sorted[0] as Unit;
  const last = sorted.at(-1) as Unit;
  const span = lo(last) + size(last) - lo(first);
  const gap = (span - sorted.reduce((sum, u) => sum + size(u), 0)) / (sorted.length - 1);
  let at = lo(first);
  return sorted.flatMap((u) => {
    const d = at - lo(u);
    at += size(u) + gap;
    return axis === 'x' ? shift(u, d, 0) : shift(u, 0, d);
  });
}

/** A line to draw while a snap holds, in world units. */
export interface SnapGuide {
  readonly axis: 'x' | 'y';
  /** The x of a vertical guide, or the y of a horizontal one. */
  readonly at: number;
  readonly from: number;
  readonly to: number;
}

/**
 * How far to nudge a moving box so one of its edges or its centre meets an
 * edge or centre of another, when one is within `threshold` (world units), and
 * the guides that show it. Each axis snaps on its own.
 */
export function snapBox(
  moving: Rect,
  others: readonly Rect[],
  threshold: number,
): { dx: number; dy: number; guides: SnapGuide[] } {
  const xs = (r: Rect) => [r.minX, (r.minX + r.maxX) / 2, r.maxX];
  const ys = (r: Rect) => [r.minY, (r.minY + r.maxY) / 2, r.maxY];

  const best = (mine: number[], pick: (r: Rect) => number[]) => {
    let found: { d: number; at: number; other: Rect } | undefined;
    for (const other of others) {
      for (const theirs of pick(other)) {
        for (const m of mine) {
          const d = theirs - m;
          if (Math.abs(d) <= threshold && (!found || Math.abs(d) < Math.abs(found.d))) {
            found = { d, at: theirs, other };
          }
        }
      }
    }
    return found;
  };

  const sx = best(xs(moving), xs);
  const sy = best(ys(moving), ys);
  const dx = sx?.d ?? 0;
  const dy = sy?.d ?? 0;
  const moved = {
    minX: moving.minX + dx,
    maxX: moving.maxX + dx,
    minY: moving.minY + dy,
    maxY: moving.maxY + dy,
  };
  const guides: SnapGuide[] = [];
  if (sx) {
    guides.push({
      axis: 'x',
      at: sx.at,
      from: Math.min(moved.minY, sx.other.minY),
      to: Math.max(moved.maxY, sx.other.maxY),
    });
  }
  if (sy) {
    guides.push({
      axis: 'y',
      at: sy.at,
      from: Math.min(moved.minX, sy.other.minX),
      to: Math.max(moved.maxX, sy.other.maxX),
    });
  }
  return { dx, dy, guides };
}
