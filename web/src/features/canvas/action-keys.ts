/**
 * The keys of the board's acts, written once (canvas/selection-toolbar,
 * canvas/shortcut-legend): the context menu shows them beside its entries, the
 * selection toolbar puts them in its hints, and the legend lists them. The key
 * handler in `canvas-surface.tsx` must contain each entry's `handles` literal,
 * which the legend's drift test checks.
 */

export interface ActionKey {
  /** Keys as shown, `Mod` standing for ⌘ or Ctrl. */
  readonly keys: readonly string[];
  /** What the legend says; absent keeps an entry out of the legend (shown in the menu only). */
  readonly legend?: string;
  /** The legend's keys when they differ from the menu's (one row for a pair of acts). */
  readonly legendKeys?: readonly string[];
  readonly needsSelection?: boolean;
  readonly needsEdit?: boolean;
  /** A literal the key handler must contain (the drift test). */
  readonly handles: string;
}

export const ACTION_KEYS = {
  selectAll: { keys: ['Mod', 'A'], legend: 'Select all', handles: "key.toLowerCase() === 'a'" },
  fit: { keys: ['F'], legend: 'Frame selection or board', handles: 'frameView()' },
  showLinks: { keys: ['L'], legend: 'Links on focus', handles: "key.toLowerCase() === 'l'" },
  paste: { keys: ['Mod', 'V'], handles: "addEventListener('paste'" },
  duplicate: {
    keys: ['Mod', 'D'],
    legend: 'Duplicate',
    needsSelection: true,
    needsEdit: true,
    handles: "key.toLowerCase() === 'd'",
  },
  copy: {
    keys: ['Mod', 'C'],
    legend: 'Copy',
    needsSelection: true,
    needsEdit: true,
    handles: "mod && event.key.toLowerCase() === 'c'",
  },
  cut: {
    keys: ['Mod', 'X'],
    legend: 'Cut',
    needsSelection: true,
    needsEdit: true,
    handles: "mod && event.key.toLowerCase() === 'x'",
  },
  delete: {
    keys: ['Del'],
    legend: 'Delete',
    needsSelection: true,
    needsEdit: true,
    handles: "event.key === 'Delete'",
  },
  opacity: {
    keys: ['0–9'],
    legend: 'Opacity',
    needsSelection: true,
    needsEdit: true,
    handles: 'DIGITS[event.key]',
  },
  flip: {
    keys: ['⇧', 'H/V'],
    legend: 'Flip',
    needsSelection: true,
    needsEdit: true,
    handles: 'FLIP_KEYS[',
  },
  flipH: { keys: ['⇧', 'H'], needsSelection: true, needsEdit: true, handles: 'FLIP_KEYS[' },
  flipV: { keys: ['⇧', 'V'], needsSelection: true, needsEdit: true, handles: 'FLIP_KEYS[' },
  crop: {
    keys: ['C'],
    legend: 'Crop image',
    needsSelection: true,
    needsEdit: true,
    handles: "!mod && !event.altKey && event.key.toLowerCase() === 'c'",
  },
  label: {
    keys: ['F2'],
    legend: 'Label group',
    needsSelection: true,
    needsEdit: true,
    handles: "'F2'",
  },
  frame: {
    keys: ['F4'],
    legend: 'Frame group',
    needsSelection: true,
    needsEdit: true,
    handles: "'F4'",
  },
  group: {
    keys: ['Mod', 'G'],
    legend: 'Group (⇧ ungroup)',
    needsSelection: true,
    needsEdit: true,
    handles: "event.key.toLowerCase() === 'g'",
  },
  ungroup: {
    keys: ['Mod', '⇧', 'G'],
    needsSelection: true,
    needsEdit: true,
    handles: 'ungroup(h, selection)',
  },
  forward: {
    keys: [']'],
    legend: 'Back, forward (⇧ to the end)',
    legendKeys: ['[', ']'],
    needsSelection: true,
    needsEdit: true,
    handles: "event.code === 'BracketRight'",
  },
  backward: {
    keys: ['['],
    needsSelection: true,
    needsEdit: true,
    handles: "event.code === 'BracketLeft'",
  },
  front: { keys: ['⇧', ']'], needsSelection: true, needsEdit: true, handles: "'front'" },
  back: { keys: ['⇧', '['], needsSelection: true, needsEdit: true, handles: "'back'" },
  copyRef: {
    keys: ['R'],
    legend: 'Copy ref',
    needsSelection: true,
    handles: "event.key.toLowerCase() === 'r'",
  },
  nudge: {
    keys: ['←↑→↓'],
    legend: 'Nudge',
    needsSelection: true,
    needsEdit: true,
    handles: 'NUDGES[',
  },
} as const satisfies Record<string, ActionKey>;

export type ActionKeyId = keyof typeof ACTION_KEYS;

/** The keys an act is bound to, as shown. */
export const keysOf = (id: ActionKeyId): readonly string[] => ACTION_KEYS[id].keys;

/** The acts the legend lists, in its order. */
export const LEGEND_ACTIONS: readonly ActionKeyId[] = [
  'selectAll',
  'duplicate',
  'copy',
  'cut',
  'group',
  'forward',
  'copyRef',
  'delete',
  'opacity',
  'flip',
  'crop',
  'label',
  'frame',
  'nudge',
];
