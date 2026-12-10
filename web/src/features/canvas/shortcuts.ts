import { ACTION_KEYS, type ActionKey, type ActionKeyId, LEGEND_ACTIONS } from './action-keys';

/**
 * Every canvas shortcut, in the order the legend shows them (canvas/shortcut-legend).
 *
 * The key handler in `canvas-surface.tsx` keeps its own inline branches, which
 * are full of special cases; this table is what a person reads. A test scans
 * the handler for each entry's `handles` so the two cannot drift apart.
 */
export interface Shortcut {
  /** Keys as shown, `Mod` standing for ⌘ or Ctrl. */
  readonly keys: readonly string[];
  readonly label: string;
  /** Only does something with a selection. */
  readonly needsSelection?: boolean;
  /** Changes the board, so it does nothing on a read-only one. */
  readonly needsEdit?: boolean;
  /** A literal the key handler must contain for this entry (the drift test). */
  readonly handles: string;
}

/** Keys and gestures that belong to the board rather than to an act on a selection. */
const BOARD_SHORTCUTS: readonly Shortcut[] = [
  { keys: ['Space'], label: 'Search', handles: 'spaceTap' },
  { keys: ['Mod', 'F'], label: 'Search', handles: "key.toLowerCase() === 'f'" },
  { keys: ['Space', 'drag'], label: 'Pan', handles: 'spaceHeld.current = true' },
  { keys: ['Shift', 'T'], label: 'Tidy selection or board', handles: 'void tidy()' },
  { keys: ['P'], label: 'Pause GIFs', handles: "key.toLowerCase() === 'p'" },
  { keys: ['+', '−'], label: 'Zoom in, out', handles: "event.key === '+'" },
  { keys: ['0'], label: 'Zoom to 100%', handles: "event.key === '0' && selection.size === 0" },
  { keys: ['?'], label: 'Hide this legend', handles: "event.key === '?'" },
  { keys: ['Mod', 'Z'], label: 'Undo', needsEdit: true, handles: "key.toLowerCase() === 'z'" },
  { keys: ['Esc'], label: 'Deselect', handles: "key === 'Escape'" },
  // Pointer gestures, not keys, but undiscoverable otherwise. A key with a
  // space in it is shown as words, not a keycap.
  {
    keys: ['Double-click empty space'],
    label: 'New note',
    needsEdit: true,
    handles: 'startNewNote.current(world)',
  },
  { keys: ['K'], label: 'New checklist', needsEdit: true, handles: 'newChecklistMid.current()' },
  { keys: ['Right click'], label: 'Menu', handles: 'openMenuAt(' },
  { keys: ['Alt + drag'], label: 'Link', needsEdit: true, handles: 'startLink(item' },
  // A click selects the whole group.
  {
    keys: ['Hold click + drag'],
    label: 'Edit one in a group',
    needsEdit: true,
    handles: 'holdToPick(',
  },
];

/**
 * Every canvas shortcut, in the order the legend shows them: the board's own,
 * then the acts' keys from the one table the menu and toolbar also read.
 */
export const SHORTCUTS: readonly Shortcut[] = [
  ...BOARD_SHORTCUTS.slice(0, 3),
  ...(['fit', 'showLinks'] as const).map(fromAction),
  ...BOARD_SHORTCUTS.slice(3),
  ...LEGEND_ACTIONS.map(fromAction),
];

function fromAction(id: ActionKeyId): Shortcut {
  const a: ActionKey = ACTION_KEYS[id];
  return {
    keys: a.legendKeys ?? a.keys,
    label: a.legend ?? id,
    handles: a.handles,
    ...(a.needsSelection ? { needsSelection: true } : {}),
    ...(a.needsEdit ? { needsEdit: true } : {}),
  };
}

/** Whether this is a Mac, where the modifier is ⌘ rather than Ctrl. */
export function isMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform;
  return /mac|iphone|ipad/i.test(platform);
}

/** One key as shown on this platform. */
export function keyLabel(key: string, mac = isMac()): string {
  if (key !== 'Mod') return key;
  return mac ? '⌘' : 'Ctrl';
}

/** The longest press of Space that still counts as a tap rather than a hold. */
export const SPACE_TAP_MS = 250;

/**
 * Tells a tap of Space (search, canvas/quick-search) from a hold (pan).
 *
 * A tap is a press released within `SPACE_TAP_MS` with nothing between: no
 * other key, no pointer press, no drag. Auto-repeat keydowns are part of the
 * same press, not a new one.
 */
export class SpaceTap {
  #downAt: number | null = null;
  #clean = false;

  down(now: number, repeat: boolean): void {
    if (repeat && this.#downAt !== null) return;
    this.#downAt = now;
    this.#clean = !repeat;
  }

  /** Another key, a pointer press or a pan while Space is down. */
  interrupt(): void {
    this.#clean = false;
  }

  /** The release: true when it was a tap. */
  up(now: number): boolean {
    const tap = this.#clean && this.#downAt !== null && now - this.#downAt < SPACE_TAP_MS;
    this.#downAt = null;
    this.#clean = false;
    return tap;
  }
}
