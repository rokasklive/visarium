/**
 * The board's context menu (canvas/context-menu): what can be done to what was
 * under the pointer, with the key that does it.
 *
 * A WAI-ARIA menu: focus moves into it on open, Up and Down walk every item
 * (disabled ones too, so their reason can be read), Home and End jump to the
 * ends, a typed letter finds the next item starting with it, Enter or Space
 * acts, Right opens a submenu and Left closes it, Esc and Tab close it and
 * hand the keyboard back to the board.
 *
 * Interface chrome and nothing more: the floating surface, border and 11px
 * type the selection toolbar uses, no shadow, no animation, and Delete set
 * apart by a divider rather than by colour.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MenuEntry, MenuGroup } from './actions';
import { keyLabel } from './shortcuts';

/** Keeps the menu clear of the window's edges. */
const MARGIN = 8;

export function ContextMenu({
  groups,
  at,
  onClose,
  label = 'Board',
}: {
  groups: readonly MenuGroup[];
  /** Where it opens, in window pixels. */
  at: { x: number; y: number };
  onClose: () => void;
  label?: string;
}) {
  return <MenuList groups={groups} at={at} onClose={onClose} label={label} onBack={onClose} root />;
}

function MenuList({
  groups,
  at,
  onClose,
  onBack,
  label,
  root = false,
  /** The parent row's right edge, so a submenu can flip to its left. */
  besideLeft,
}: {
  groups: readonly MenuGroup[];
  at: { x: number; y: number };
  onClose: () => void;
  onBack: () => void;
  label: string;
  root?: boolean;
  besideLeft?: number;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const [open, setOpen] = useState<{ id: string; top: number; left: number; right: number } | null>(
    null,
  );
  const typed = useRef('');

  // Measured, then flipped and clamped inside the window before it is shown.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = at.x;
    if (left + w > vw - MARGIN) left = besideLeft !== undefined ? besideLeft - w : at.x - w;
    left = Math.max(MARGIN, Math.min(left, vw - w - MARGIN));
    let top = at.y;
    if (top + h > vh - MARGIN) top = root ? at.y - h : vh - h - MARGIN;
    top = Math.max(MARGIN, Math.min(top, vh - h - MARGIN));
    setPlace({ left, top });
  }, [at.x, at.y, besideLeft, root]);

  useEffect(() => {
    if (place) ref.current?.querySelector<HTMLButtonElement>(':scope > div > button')?.focus();
  }, [place]);

  const items = () => [
    ...(ref.current?.querySelectorAll<HTMLButtonElement>(':scope > div > button') ?? []),
  ];

  const move = (to: number) => {
    const list = items();
    if (list.length === 0) return;
    list[(to + list.length) % list.length]?.focus();
  };
  const current = () => items().indexOf(document.activeElement as HTMLButtonElement);

  const openSub = (entry: MenuEntry, button: HTMLButtonElement) => {
    const r = button.getBoundingClientRect();
    setOpen({ id: entry.id, top: r.top - 4, left: r.left, right: r.right });
  };

  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      data-testid={root ? 'context-menu' : 'context-submenu'}
      style={{
        position: 'fixed',
        left: place?.left ?? at.x,
        top: place?.top ?? at.y,
        visibility: place ? 'visible' : 'hidden',
      }}
      className="z-50 min-w-44 rounded border border-line-strong bg-surface/95 py-1 text-[11px] text-ink"
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        e.stopPropagation();
        const i = current();
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          move(i + 1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          move(i < 0 ? -1 : i - 1);
        } else if (e.key === 'Home') {
          e.preventDefault();
          move(0);
        } else if (e.key === 'End') {
          e.preventDefault();
          move(-1);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          root ? onClose() : onBack();
        } else if (e.key === 'ArrowLeft' && !root) {
          e.preventDefault();
          onBack();
        } else if (e.key === 'Tab') {
          e.preventDefault();
          onClose();
        } else if (e.key.length === 1 && /\S/.test(e.key) && !e.metaKey && !e.ctrlKey) {
          // Type-ahead: the next item starting with the letter, from the one after this.
          typed.current = e.key.toLowerCase();
          const list = items();
          for (let n = 1; n <= list.length; n++) {
            const b = list[(i + n) % list.length];
            if (b?.dataset.label?.toLowerCase().startsWith(typed.current)) {
              b.focus();
              break;
            }
          }
        }
      }}
    >
      {groups.map((group, g) =>
        group.length === 0 ? null : (
          // biome-ignore lint/suspicious/noArrayIndexKey: groups have no identity beyond their place
          <div key={g} role="none" className="contents">
            {g > 0 && <hr className="my-1 border-line" />}
            {group.map((entry) => (
              <Row
                key={entry.id}
                entry={entry}
                expanded={open?.id === entry.id}
                onRun={() => {
                  entry.run?.();
                  onClose();
                }}
                onOpenSub={openSub}
              />
            ))}
          </div>
        ),
      )}
      {open &&
        (() => {
          const entry = groups.flat().find((e) => e.id === open.id);
          if (!entry?.submenu) return null;
          return (
            <MenuList
              groups={entry.submenu}
              at={{ x: open.right, y: open.top }}
              besideLeft={open.left}
              label={entry.label}
              onClose={onClose}
              onBack={() => {
                setOpen(null);
                (
                  ref.current?.querySelector(`[data-id="${entry.id}"]`) as HTMLElement | null
                )?.focus();
              }}
            />
          );
        })()}
    </div>
  );
}

function Row({
  entry,
  expanded,
  onRun,
  onOpenSub,
}: {
  entry: MenuEntry;
  expanded: boolean;
  onRun: () => void;
  onOpenSub: (entry: MenuEntry, button: HTMLButtonElement) => void;
}) {
  const disabled = entry.disabled !== undefined;
  const radio = entry.checked !== undefined;
  const hover = useRef<number | undefined>(undefined);
  const act = (button: HTMLButtonElement) => {
    if (disabled) return;
    if (entry.submenu) onOpenSub(entry, button);
    else onRun();
  };
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the role is menuitemradio whenever aria-checked is set
    <button
      type="button"
      role={radio ? 'menuitemradio' : 'menuitem'}
      data-id={entry.id}
      data-label={entry.label}
      aria-disabled={disabled || undefined}
      aria-description={entry.disabled}
      aria-checked={radio ? entry.checked : undefined}
      aria-haspopup={entry.submenu ? 'menu' : undefined}
      aria-expanded={entry.submenu ? expanded : undefined}
      title={entry.disabled}
      tabIndex={-1}
      className={`flex w-full items-center gap-3 px-2 py-[3px] text-left outline-none hover:bg-surface-raised focus-visible:bg-surface-raised focus:bg-surface-raised ${
        disabled ? 'text-ink-disabled' : 'text-ink'
      }`}
      // Keep focus where it is on press, so the board's own keys are not lost
      // to a button that is about to disappear.
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={(e) => {
        const button = e.currentTarget;
        button.focus();
        window.clearTimeout(hover.current);
        if (entry.submenu && !disabled)
          hover.current = window.setTimeout(() => onOpenSub(entry, button), 150);
      }}
      onMouseLeave={() => window.clearTimeout(hover.current)}
      onClick={(e) => act(e.currentTarget)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ' || (e.key === 'ArrowRight' && entry.submenu)) {
          e.preventDefault();
          e.stopPropagation();
          act(e.currentTarget);
        }
      }}
    >
      <span className="w-3 text-ink-dim">{radio && entry.checked ? '•' : ''}</span>
      <span className="flex-1 whitespace-nowrap">{entry.label}</span>
      {entry.keys && (
        <span className="whitespace-nowrap text-ink-dim">
          {entry.keys.map((k) => keyLabel(k)).join(entry.keys.includes('Mod') ? '' : ' ')}
        </span>
      )}
      {entry.submenu && <span className="text-ink-dim">›</span>}
    </button>
  );
}
