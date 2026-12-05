/**
 * Item refs as agents see them (canvas/item-refs): `n1`, `d2`, with a diagram
 * element or a checklist task after it: `d2#Server`, `c1/t3`.
 *
 * The server numbers items and says so in three places, and each is noted
 * here: the board snapshot, the batch it applied for us, and the operations it
 * broadcasts from everyone else. A ref is unknown only for the moment between
 * making an item here and the server's answer.
 */
import type { CanvasDocument, GroupId, ItemId } from '@visarium/canvas-core';

const known = new Map<string, string>();

/** Refs from snapshot items: `{ id, ref }`. */
export function noteRefs(items: readonly { id?: unknown; ref?: unknown }[]): void {
  for (const item of items) {
    if (typeof item.id === 'string' && typeof item.ref === 'string') known.set(item.id, item.ref);
  }
}

/** Refs from applied or broadcast operations: a creation carries its `ref`. */
export function noteRefsFromOps(ops: readonly unknown[]): void {
  for (const op of ops) {
    const o = op as { type?: unknown; itemId?: unknown; groupId?: unknown; ref?: unknown };
    const id = o?.type === 'item.create' ? o.itemId : o?.type === 'group.create' ? o.groupId : null;
    if (typeof id === 'string' && typeof o.ref === 'string') known.set(id, o.ref);
  }
}

/** A group's ref (`g1`), or undefined while the server has not numbered it yet. */
export const groupRefFor = (groupId: GroupId): string | undefined => known.get(groupId);

/** An item's ref, or undefined while the server has not numbered it yet. */
export function refFor(
  doc: CanvasDocument,
  itemId: ItemId,
  element?: string | null,
): string | undefined {
  const item = doc.item(itemId);
  const base = known.get(itemId);
  if (!item || !base) return undefined;
  if (!element) return base;
  return item.content.kind === 'checklist' ? `${base}/${element}` : `${base}#${element}`;
}
