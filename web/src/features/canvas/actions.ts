/**
 * What can be done to what is on the board, as one table
 * (canvas/context-menu, canvas/selection-toolbar).
 *
 * The context menu renders these entries, the key handler runs them by key,
 * and the selection toolbar calls the same `run`s for the controls they share.
 * A label, a key and an availability are written once here, so the three
 * surfaces cannot disagree about them.
 *
 * Hidden by kind, disabled by state: an entry that can never apply to what the
 * menu is for is left out; one that applies but cannot act right now stays in
 * its place with its reason.
 */
import {
  type AlignEdge,
  alignSelection,
  type CanvasDocument,
  type CanvasItem,
  type CanvasOperationBody,
  canFlip,
  deleteItemsBodies,
  distributeSelection,
  flipSelection,
  type ItemId,
  isFullCrop,
  LINK_TYPES,
  type LinkId,
  type LinkType,
  newGroupId,
  newLinkId,
  resetCrop,
  type TaskState,
  zStep,
  zToEdge,
} from '@visarium/canvas-core';
import { keysOf } from './action-keys';
import { noteStatus, STATES, statusLabel, withStatus } from './objects/status';
import { groupRefFor } from './refs';
import {
  centerpieceOf,
  collisionBodies,
  collisionState,
  cropTargetOf,
  soleGroupId,
} from './selection-toolbar';

/** One row of a menu. */
export interface MenuEntry {
  readonly id: string;
  readonly label: string;
  /** Keys as shown, `Mod` for ⌘ or Ctrl; omitted when the entry has none. */
  readonly keys?: readonly string[];
  /** Why it cannot act now; absent when it can. */
  readonly disabled?: string;
  /** A choice in a set of choices, and whether it is the current one. */
  readonly checked?: boolean;
  readonly run?: () => void;
  readonly submenu?: readonly MenuGroup[];
}
export type MenuGroup = readonly MenuEntry[];

/** What the board hands the actions: its document and the acts only it can do. */
export interface ActionHost {
  readonly doc: CanvasDocument;
  readonly readOnly: boolean;
  commit(...bodies: CanvasOperationBody[]): void;
  setSelection(ids: Iterable<ItemId>): void;
  frameView(): void;
  /** Opens the label field, as F2 does. */
  openLabel(): void;
  toggleCrop(item: CanvasItem): void;
  editSource(item: CanvasItem): void;
  duplicate(ids: ReadonlySet<ItemId>): void;
  copy(ids: ReadonlySet<ItemId>): void;
  /** Copies, then deletes what the clipboard took. */
  cut(ids: ReadonlySet<ItemId>): void;
  /** Reads the system clipboard and places what it holds at the menu's point. */
  pasteAt(): void;
  /** Why Paste cannot act now, when that is known. */
  readonly pasteBlocked: string | undefined;
  copyRefs(refs: readonly string[]): void;
  refOf(itemId: ItemId, element?: string | null): string | undefined;
  /** Starts a link from an item (or one element inside it) that the next click completes. */
  startLinkFrom(itemId: ItemId, element: string | null): void;
  linkPair(from: ItemId, to: ItemId): boolean;
  newObjectAt(kind: 'note' | 'diagram' | 'checklist'): void;
  /** Opens a checklist's title, one of its tasks, or a new task at an index, for typing. */
  openChecklist(
    item: CanvasItem,
    at: { readonly title: true } | { readonly taskId: string } | { readonly index: number },
  ): void;
  addImages(): void;
  selectAll(): void;
  linksOnFocus: boolean;
  toggleLinksOnFocus(): void;
}

const kindsOf = (doc: CanvasDocument, ids: ReadonlySet<ItemId>) =>
  new Set([...ids].map((id) => doc.item(id)?.content.kind).filter(Boolean));

const pasteEntry = (host: ActionHost, id: string, label: string): MenuEntry => ({
  id,
  label,
  keys: keysOf('paste'),
  ...(host.pasteBlocked ? { disabled: host.pasteBlocked } : {}),
  run: host.pasteAt,
});

/**
 * The refs Copy ref and `R` copy (canvas/item-refs): the element under the
 * pointer, one whole group as its group, otherwise every item in board order.
 */
export function refsOf(
  host: Pick<ActionHost, 'doc' | 'refOf'>,
  ids: ReadonlySet<ItemId>,
  under?: { itemId: ItemId; element: string | null },
): (string | undefined)[] {
  if (under?.element && ids.has(under.itemId) && ids.size === 1) {
    return [host.refOf(under.itemId, under.element)];
  }
  const groupId = ids.size > 1 ? soleGroupId(host.doc, ids) : undefined;
  const groupRef = groupId ? groupRefFor(groupId) : undefined;
  if (groupRef) return [groupRef];
  return [...ids]
    .map((id) => host.doc.item(id))
    .filter((item): item is CanvasItem => item !== undefined)
    .sort((a, b) => a.z - b.z)
    .map((item) => host.refOf(item.id));
}

/** Bring forward and the rest: the bodies, or why there are none. */
function stackEntry(
  host: ActionHost,
  id: string,
  label: string,
  keys: readonly string[],
  bodies: CanvasOperationBody[],
  reason: string,
): MenuEntry {
  return {
    id,
    label,
    keys,
    ...(bodies.length === 0 ? { disabled: reason } : {}),
    run: () => host.commit(...bodies),
  };
}

const ALIGN: readonly [AlignEdge, string][] = [
  ['left', 'Align left'],
  ['centre', 'Align centre'],
  ['right', 'Align right'],
  ['top', 'Align top'],
  ['middle', 'Align middle'],
  ['bottom', 'Align bottom'],
];

/** The Align and Distribute choices, shared by the menu and the toolbar's Arrange. */
export function arrangeGroups(host: ActionHost, ids: ReadonlySet<ItemId>): MenuGroup[] {
  const tooFewToDistribute = 'Select three or more items to distribute them';
  return [
    ALIGN.map(([edge, label]) => ({
      id: `align-${edge}`,
      label,
      run: () => host.commit(...alignSelection(host.doc, ids, edge)),
    })),
    (['x', 'y'] as const).map((axis) => {
      const bodies = distributeSelection(host.doc, ids, axis);
      return {
        id: `distribute-${axis}`,
        label: axis === 'x' ? 'Distribute horizontally' : 'Distribute vertically',
        ...(ids.size < 3 ? { disabled: tooFewToDistribute } : {}),
        run: () => host.commit(...bodies),
      };
    }),
  ];
}

/** Why the selection cannot be arranged, or nothing when it can. */
export function arrangeBlocked(ids: ReadonlySet<ItemId>): string | undefined {
  return ids.size < 2 ? 'Select two or more items to arrange them' : undefined;
}

/**
 * The menu for one or more items (canvas/context-menu): the target kind's own
 * acts, refs and links, the clipboard, grouping, stacking, fit, delete.
 */
export function itemMenu(
  host: ActionHost,
  ids: ReadonlySet<ItemId>,
  under?: { itemId: ItemId; element: string | null },
): MenuGroup[] {
  const { doc } = host;
  const kinds = kindsOf(doc, ids);
  const only = (k: CanvasItem['content']['kind']) => kinds.size === 1 && kinds.has(k);
  const edit = !host.readOnly;
  const single = ids.size === 1 ? doc.item([...ids][0] as ItemId) : undefined;
  const groups: MenuEntry[][] = [];

  // 1. The kind's own acts.
  const own: MenuEntry[] = [];
  if (edit && single && (single.content.kind === 'note' || single.content.kind === 'diagram')) {
    own.push({
      id: 'edit-source',
      label: 'Edit source',
      run: () => host.editSource(single),
    });
  }
  if (edit && single?.content.kind === 'checklist') {
    const list = single.content;
    const done = list.tasks.filter((t) => t.state === 'done');
    own.push(
      {
        id: 'add-task',
        label: 'Add task',
        run: () => host.openChecklist(single, { index: list.tasks.length }),
      },
      { id: 'rename', label: 'Rename', run: () => host.openChecklist(single, { title: true }) },
      {
        id: 'clear-done',
        label: 'Clear done tasks',
        ...(done.length ? {} : { disabled: 'No task is done' }),
        run: () =>
          host.commit(
            ...done.map(
              (t): CanvasOperationBody => ({
                type: 'task.remove',
                itemId: single.id,
                taskId: t.id,
              }),
            ),
          ),
      },
    );
  }
  if (edit && only('image')) {
    const target = cropTargetOf(doc, ids);
    own.push({
      id: 'crop',
      label: 'Crop',
      keys: keysOf('crop'),
      ...(target ? {} : { disabled: 'Select one image to crop it' }),
      run: () => target && host.toggleCrop(target),
    });
    const cropped = target !== undefined && !isFullCrop(target.crop);
    own.push({
      id: 'reset-crop',
      label: 'Reset crop',
      ...(cropped ? {} : { disabled: 'Nothing is cropped' }),
      run: () => {
        if (target && cropped)
          host.commit({ type: 'item.transform', itemId: target.id, ...resetCrop(target) });
      },
    });
  }
  if (edit && single?.content.kind === 'note') {
    const source = single.content.source;
    const status = noteStatus(source);
    if (status && status.kind !== 'none') {
      const kind = status.kind;
      own.push({
        id: 'status',
        label: 'Status',
        submenu: [
          STATES[kind].map((state) => ({
            id: `status-${state}`,
            label: statusLabel({ kind, state, raw: state }),
            checked: state === status.state,
            run: () => {
              const next = withStatus(source, state);
              if (next !== undefined && next !== source)
                host.commit({
                  type: 'item.source',
                  itemId: single.id,
                  source: next,
                  ...(single.revision !== undefined ? { baseRevision: single.revision } : {}),
                });
            },
          })),
        ],
      });
    }
  }
  if (own.length) groups.push(own);

  // 2. Refs and links.
  const refs = refsOf(host, ids, under);
  const known = refs.every((r) => r !== undefined);
  const links: MenuEntry[] = [
    {
      id: 'copy-ref',
      label: 'Copy ref',
      keys: keysOf('copyRef'),
      ...(known ? {} : { disabled: 'Saving…' }),
      run: () => known && host.copyRefs(refs as string[]),
    },
  ];
  if (edit) {
    const from =
      under && ids.has(under.itemId)
        ? under
        : single
          ? { itemId: single.id, element: null }
          : undefined;
    links.push({
      id: 'link-to',
      label: 'Link to…',
      ...(from ? {} : { disabled: 'Right-click one item to link from it' }),
      run: () => from && host.startLinkFrom(from.itemId, from.element),
    });
    if (ids.size === 2) {
      const [a, b] = [...ids] as [ItemId, ItemId];
      links.push({ id: 'link-pair', label: 'Link these two', run: () => host.linkPair(a, b) });
    }
  }
  groups.push(links);

  // 3. The clipboard.
  const clip: MenuEntry[] = [];
  if (edit) {
    clip.push({
      id: 'cut',
      label: 'Cut',
      keys: keysOf('cut'),
      run: () => host.cut(ids),
    });
  }
  clip.push({
    id: 'copy',
    label: 'Copy',
    // ⌘C is an editor's key; a viewer copies from here.
    ...(edit ? { keys: keysOf('copy') } : {}),
    run: () => host.copy(ids),
  });
  if (edit) clip.push(pasteEntry(host, 'paste', 'Paste'));
  if (edit)
    clip.push({
      id: 'duplicate',
      label: 'Duplicate',
      keys: keysOf('duplicate'),
      run: () => host.duplicate(ids),
    });
  groups.push(clip);

  if (edit) {
    // 4. Grouping.
    const groupId = soleGroupId(doc, ids);
    const framed = groupId ? (doc.group(groupId)?.frame ?? false) : false;
    groups.push([
      groupId
        ? {
            id: 'ungroup',
            label: 'Ungroup',
            keys: keysOf('ungroup'),
            run: () => ungroup(host, ids),
          }
        : { id: 'group', label: 'Group', keys: keysOf('group'), run: () => group(host, ids) },
      { id: 'label', label: 'Label', keys: keysOf('label'), run: host.openLabel },
      {
        id: 'frame',
        label: framed ? 'Unframe' : 'Frame',
        keys: keysOf('frame'),
        ...(groupId ? {} : { disabled: 'Select exactly one whole group to frame it' }),
        run: () => groupId && host.commit({ type: 'group.frame', groupId, frame: !framed }),
      },
    ]);

    // 5. Stacking and arrangement.
    const stack: MenuEntry[] = [
      stackEntry(
        host,
        'forward',
        'Bring forward',
        keysOf('forward'),
        zStep(doc, ids, 'forward'),
        'Nothing above overlaps it',
      ),
      stackEntry(
        host,
        'backward',
        'Send backward',
        keysOf('backward'),
        zStep(doc, ids, 'backward'),
        'Nothing below overlaps it',
      ),
      stackEntry(
        host,
        'front',
        'Bring to front',
        keysOf('front'),
        zToEdge(doc, ids, 'front'),
        'Already in front',
      ),
      stackEntry(
        host,
        'back',
        'Send to back',
        keysOf('back'),
        zToEdge(doc, ids, 'back'),
        'Already at the back',
      ),
    ];
    if (ids.size >= 2)
      stack.push({
        id: 'arrange',
        label: 'Align and distribute',
        submenu: arrangeGroups(host, ids),
      });
    groups.push(stack);
  }

  // 6. Fit, and 7. delete, last.
  groups.push([{ id: 'fit', label: 'Fit selection', keys: keysOf('fit'), run: host.frameView }]);
  if (edit) {
    groups.push([
      {
        id: 'delete',
        label: ids.size > 1 ? `Delete ${ids.size} items` : 'Delete',
        keys: keysOf('delete'),
        run: () => {
          host.commit(...deleteItemsBodies(doc, ids));
          host.setSelection([]);
        },
      },
    ]);
  }
  return groups;
}

export function group(host: ActionHost, ids: ReadonlySet<ItemId>): void {
  if (soleGroupId(host.doc, ids)) return;
  host.commit({ type: 'group.create', groupId: newGroupId(), memberIds: [...ids] });
}

export function ungroup(host: ActionHost, ids: ReadonlySet<ItemId>): void {
  const groupId = soleGroupId(host.doc, ids);
  if (!groupId) return;
  host.commit({ type: 'group.delete', groupId });
  host.setSelection(ids);
}

/** The menu for empty board: placement there, then the view. */
export function emptyMenu(host: ActionHost): MenuGroup[] {
  const view: MenuGroup = [
    { id: 'select-all', label: 'Select all', keys: keysOf('selectAll'), run: host.selectAll },
    { id: 'fit-board', label: 'Fit board', keys: keysOf('fit'), run: host.frameView },
    {
      id: 'show-links',
      label: 'Show all links',
      keys: keysOf('showLinks'),
      checked: !host.linksOnFocus,
      run: host.toggleLinksOnFocus,
    },
  ];
  if (host.readOnly) return [view];
  return [
    [
      pasteEntry(host, 'paste-here', 'Paste here'),
      { id: 'new-note', label: 'New note here', run: () => host.newObjectAt('note') },
      { id: 'new-diagram', label: 'New diagram here', run: () => host.newObjectAt('diagram') },
      {
        id: 'new-checklist',
        label: 'New checklist here',
        run: () => host.newObjectAt('checklist'),
      },
      { id: 'add-images', label: 'Add images…', run: host.addImages },
    ],
    view,
  ];
}

/** The menu for a link: its type, its direction, its ends, delete. */
export function linkMenu(
  host: ActionHost,
  link: {
    id: LinkId;
    from: { itemId: ItemId; element?: string | null };
    to: { itemId: ItemId; element?: string | null };
    linkType: LinkType;
  },
  onDeleted: () => void,
): MenuGroup[] {
  if (host.readOnly) {
    return [
      [
        {
          id: 'select-ends',
          label: 'Select both ends',
          run: () => host.setSelection([link.from.itemId, link.to.itemId]),
        },
      ],
    ];
  }
  return [
    LINK_TYPES.map((t) => ({
      id: `type-${t}`,
      label: t,
      checked: t === link.linkType,
      run: () =>
        t !== link.linkType && host.commit({ type: 'link.set', linkId: link.id, linkType: t }),
    })),
    [
      { id: 'reverse', label: 'Reverse direction', run: () => host.commit(...reverseBodies(link)) },
      {
        id: 'select-ends',
        label: 'Select both ends',
        run: () => host.setSelection([link.from.itemId, link.to.itemId]),
      },
    ],
    [
      {
        id: 'delete-link',
        label: 'Delete link',
        keys: keysOf('delete'),
        run: () => {
          host.commit({ type: 'link.delete', linkId: link.id });
          onDeleted();
        },
      },
    ],
  ];
}

/** The menu for one line standing for several links between the same two items. */
export function bundleMenu(
  host: ActionHost,
  link: { from: { itemId: ItemId }; to: { itemId: ItemId } },
  count: number,
): MenuGroup[] {
  return [
    [
      {
        id: 'show-bundle',
        label: `Show its ${count} links`,
        run: () => host.setSelection([link.from.itemId]),
      },
      {
        id: 'select-ends',
        label: 'Select both ends',
        run: () => host.setSelection([link.from.itemId, link.to.itemId]),
      },
    ],
  ];
}

/** A reversed link: the same type between the same anchors, the other way. */
export function reverseBodies(link: {
  id: LinkId;
  from: { itemId: ItemId; element?: string | null };
  to: { itemId: ItemId; element?: string | null };
  linkType: LinkType;
}): CanvasOperationBody[] {
  return [
    { type: 'link.delete', linkId: link.id },
    {
      type: 'link.add',
      linkId: newLinkId(),
      from: { itemId: link.to.itemId, element: link.to.element ?? null },
      to: { itemId: link.from.itemId, element: link.from.element ?? null },
      linkType: link.linkType,
    },
  ];
}

const TASK_STATES: readonly [TaskState, string][] = [
  ['todo', 'Todo'],
  ['doing', 'Doing'],
  ['done', 'Done'],
  ['blocked', 'Blocked'],
];

/** The menu for one checklist task. */
export function taskMenu(
  host: ActionHost,
  item: CanvasItem,
  taskId: string,
  stamp: () => object,
): MenuGroup[] {
  if (item.content.kind !== 'checklist') return [];
  const task = item.content.tasks.find((t) => t.id === taskId);
  if (!task) return [];
  const ref = host.refOf(item.id, taskId);
  const copyRef: MenuEntry = {
    id: 'copy-ref',
    label: 'Copy ref',
    ...(ref ? {} : { disabled: 'Saving…' }),
    run: () => ref && host.copyRefs([ref]),
  };
  if (host.readOnly) return [[copyRef]];
  const list = item.content;
  const index = list.tasks.findIndex((t) => t.id === taskId);
  const move = (dir: -1 | 1): MenuEntry => ({
    id: dir < 0 ? 'move-task-up' : 'move-task-down',
    label: dir < 0 ? 'Move up' : 'Move down',
    keys: ['⌥', dir < 0 ? '↑' : '↓'],
    ...(list.tasks[index + dir] ? {} : { disabled: dir < 0 ? 'Already first' : 'Already last' }),
    run: () =>
      list.tasks[index + dir] &&
      host.commit({ type: 'task.move', itemId: item.id, taskId, index: index + dir }),
  });
  return [
    [
      { id: 'edit-task', label: 'Edit', run: () => host.openChecklist(item, { taskId }) },
      {
        id: 'insert-task',
        label: 'Insert task below',
        run: () => host.openChecklist(item, { index: index + 1 }),
      },
    ],
    TASK_STATES.map(([state, label]) => ({
      id: `task-${state}`,
      label,
      checked: task.state === state,
      run: () =>
        task.state !== state &&
        host.commit({ type: 'task.set', itemId: item.id, taskId, state, ...stamp() }),
    })),
    [move(-1), move(1)],
    [copyRef],
    [
      {
        id: 'delete-task',
        label: 'Delete task',
        run: () => host.commit({ type: 'task.remove', itemId: item.id, taskId }),
      },
    ],
  ];
}

/** One control on the selection toolbar, as the table describes it. */
export interface ToolbarSlot {
  readonly label: string;
  readonly keys?: readonly string[];
  /** What the control says on hover, when it says more than its label. */
  readonly hint?: string;
  /** Why it cannot act now; absent when it can. */
  readonly unavailable?: string;
  readonly pressed?: boolean | 'mixed';
  /** Runs the act; `at` is where the control is, for one that opens choices. */
  readonly run: (at?: { x: number; y: number }) => void;
}

export type ToolbarSlotId =
  | 'frame'
  | 'collision'
  | 'centerpiece'
  | 'flipH'
  | 'flipV'
  | 'crop'
  | 'resetCrop'
  | 'front'
  | 'back'
  | 'group'
  | 'arrange'
  | 'duplicate'
  | 'delete';

/**
 * The selection toolbar's simple controls (canvas/selection-toolbar): the same
 * acts, names, keys and availability as the menu and the keys. The toolbar
 * keeps only what is its own — Take out's drag, the label field, the opacity
 * slider and the fold.
 */
export function toolbarSlots(
  host: ActionHost,
  ids: ReadonlySet<ItemId>,
  extra: {
    cropping: boolean;
    toggleCrop: () => void;
    arrange: (at: { x: number; y: number }) => void;
  },
): Record<ToolbarSlotId, ToolbarSlot> {
  const { doc } = host;
  const groupId = soleGroupId(doc, ids);
  const framed = groupId ? (doc.group(groupId)?.frame ?? false) : false;
  const centerpiece = centerpieceOf(doc, ids);
  const isCenterpiece = centerpiece !== undefined && doc.centerpiece === centerpiece;
  const collision = collisionState(doc, ids);
  const flippable = canFlip(doc, ids);
  const cropTarget = cropTargetOf(doc, ids);
  const cropped = cropTarget !== undefined && !isFullCrop(cropTarget.crop);
  const noFlip = 'Select an image to flip it';
  const flip = (axis: 'x' | 'y') => () => {
    if (flippable) host.commit(...flipSelection(doc, ids, axis));
  };

  return {
    frame: {
      label: framed ? 'Unframe' : 'Frame',
      keys: keysOf('frame'),
      ...(groupId ? {} : { unavailable: 'Select exactly one whole group to frame it' }),
      ...(framed ? { pressed: true } : {}),
      run: () => groupId && host.commit({ type: 'group.frame', groupId, frame: !framed }),
    },
    collision: {
      label: 'Collision',
      hint:
        collision === 'on'
          ? 'Collision on: moved aside when something lands on it'
          : collision === 'off'
            ? 'Collision off: never moved by the board'
            : 'Collision is mixed: turn it on for all',
      ...(collision === 'on'
        ? { pressed: true }
        : collision === 'mixed'
          ? { pressed: 'mixed' as const }
          : {}),
      run: () => host.commit(...collisionBodies(doc, ids, collision !== 'on')),
    },
    centerpiece: {
      label: isCenterpiece ? 'Clear centerpiece' : 'Make centerpiece',
      ...(centerpiece
        ? {
            hint: isCenterpiece
              ? 'The board opens on this. Press to clear.'
              : 'Open the board on this',
          }
        : { unavailable: 'Select one item or one whole group to open the board on it' }),
      ...(isCenterpiece ? { pressed: true } : {}),
      run: () =>
        centerpiece &&
        host.commit({ type: 'board.centerpiece', target: isCenterpiece ? null : centerpiece }),
    },
    flipH: {
      label: 'Flip H',
      keys: keysOf('flipH'),
      ...(flippable ? {} : { unavailable: noFlip }),
      run: flip('x'),
    },
    flipV: {
      label: 'Flip V',
      keys: keysOf('flipV'),
      ...(flippable ? {} : { unavailable: noFlip }),
      run: flip('y'),
    },
    crop: {
      label: 'Crop',
      keys: keysOf('crop'),
      ...(cropTarget
        ? { hint: 'Crop (C) — or hold Ctrl+Alt and drag a handle' }
        : { unavailable: 'Select one image to crop it' }),
      ...(extra.cropping ? { pressed: true } : {}),
      run: () => cropTarget && extra.toggleCrop(),
    },
    resetCrop: {
      label: 'Reset crop',
      ...(cropped
        ? { hint: 'Show the whole original again' }
        : { unavailable: 'Nothing is cropped' }),
      run: () => {
        if (cropTarget && cropped)
          host.commit({ type: 'item.transform', itemId: cropTarget.id, ...resetCrop(cropTarget) });
      },
    },
    front: {
      label: 'Front',
      keys: keysOf('front'),
      run: () => host.commit(...zToEdge(doc, ids, 'front')),
    },
    back: {
      label: 'Back',
      keys: keysOf('back'),
      run: () => host.commit(...zToEdge(doc, ids, 'back')),
    },
    group: groupId
      ? { label: 'Ungroup', keys: keysOf('ungroup'), run: () => ungroup(host, ids) }
      : { label: 'Group', keys: keysOf('group'), run: () => group(host, ids) },
    arrange: {
      label: 'Arrange',
      ...(arrangeBlocked(ids)
        ? { unavailable: arrangeBlocked(ids) as string }
        : { hint: 'Align and distribute' }),
      run: (at) => at && !arrangeBlocked(ids) && extra.arrange(at),
    },
    duplicate: { label: 'Duplicate', keys: keysOf('duplicate'), run: () => host.duplicate(ids) },
    delete: {
      label: 'Delete',
      keys: keysOf('delete'),
      run: () => {
        // The same path as the Delete key: links go as their own operations
        // first, so one undo brings them back with the items.
        host.commit(...deleteItemsBodies(doc, ids));
        host.setSelection([]);
      },
    },
  };
}
