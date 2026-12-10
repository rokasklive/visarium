/**
 * Editing an object in place (spec: notes, diagrams, checklists; design D7).
 *
 * A temporary DOM field laid exactly over the object: same place, same width
 * in world units, scaled by the camera's zoom and turned by the item's
 * rotation, so editing happens where the thing is, with no panel or dialog.
 * It exists only while editing; at rest the canvas draws the bitmap.
 */

import {
  type ClipboardEvent,
  type CSSProperties,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

/** Where the field sits: screen px of the item-local point it starts at. */
export interface Placement {
  readonly left: number;
  readonly top: number;
  /** Degrees, the item's rotation. */
  readonly rotation: number;
  readonly zoom: number;
  /** World units: the field is laid out at this width, then scaled by zoom. */
  readonly width: number;
}

export function frame(p: Placement): CSSProperties {
  return {
    position: 'absolute',
    left: p.left,
    top: p.top,
    width: p.width,
    transformOrigin: '0 0',
    transform: `rotate(${p.rotation}deg) scale(${p.zoom})`,
  };
}

/** Calls `fn` once, however many of Escape, blur and unmount fire. */
function useOnce<T extends unknown[]>(fn: (...args: T) => void) {
  const done = useRef(false);
  const latest = useRef(fn);
  latest.current = fn;
  return (...args: T) => {
    if (done.current) return;
    done.current = true;
    latest.current(...args);
  };
}

/**
 * A note's Markdown or a diagram's source, as plain text. `onChange` hears
 * every edit (the caller debounces its saves); `onDone` hears the final text
 * once, on Escape or when focus leaves.
 */
export function SourceEditor({
  placement,
  initial,
  error,
  label,
  onChange,
  onDone,
}: {
  placement: Placement;
  initial: string;
  /** A diagram's parse error, shown while its source is being edited (spec). */
  error?: string | undefined;
  label: string;
  onChange: (text: string) => void;
  onDone: (text: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const [value, setValue] = useState(initial);
  const done = useOnce(onDone);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  // Grows with its text, like the object it stands in for.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measured whenever the text changes
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  return (
    <div style={frame(placement)} data-testid="object-editor">
      <textarea
        ref={ref}
        aria-label={label}
        value={value}
        spellCheck={false}
        onChange={(e) => {
          setValue(e.target.value);
          onChange(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            done(value);
          }
        }}
        onBlur={() => done(value)}
        className="block w-full resize-none overflow-hidden rounded border border-line-strong bg-surface-raised px-2 py-1.5 font-mono text-[13px] text-ink leading-[1.45] outline-none focus:border-accent"
      />
      {error ? (
        <p
          role="alert"
          className="mt-1 rounded bg-surface-raised px-2 py-1 font-mono text-[11px] text-ink-dim leading-snug"
        >
          {error.split('\n')[0]}
        </p>
      ) : null}
    </div>
  );
}

/** Where the caret can leave a field: off its first line going up, its last going down. */
function atEdge(el: HTMLTextAreaElement, dir: -1 | 1): boolean {
  if (el.selectionStart !== el.selectionEnd) return false;
  const line = Number.parseFloat(getComputedStyle(el).lineHeight) || 20;
  if (el.scrollHeight < line * 1.8) return true; // one line: nowhere else to go
  return dir < 0 ? el.selectionStart === 0 : el.selectionEnd === el.value.length;
}

/** Grows a textarea to its text, so a long task is edited wrapped, as it is drawn. */
function useAutoHeight(ref: RefObject<HTMLTextAreaElement | null>) {
  // ponytail: every render, not on the value: a reflow of one small field.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  });
}

/** What a checklist field asks of its owner; the owner decides what comes next. */
export interface FieldActions {
  /** Enter: commit and ask for the next line. */
  onEnter: (text: string) => void;
  /** Backspace in an empty field. */
  onBackspaceEmpty?: () => void;
  /** Focus left, or Escape: commit and stop. */
  onDone: (text: string) => void;
  /** ↑/↓ off the edge, Tab and Shift-Tab: commit and edit the line before or after. */
  onMove?: (dir: -1 | 1, text: string) => void;
  /** Alt+↑/↓: commit and move this task up or down, still editing it. */
  onReorder?: (dir: -1 | 1, text: string) => void;
  /** Mod+Enter: commit and tick the task off or back on, still editing it. */
  onToggle?: (text: string) => void;
  /** A paste of several lines: the field's text with the paste in it, line by line. */
  onPasteLines?: (lines: string) => void;
}

/**
 * One line of a checklist: a task's text or the title, wrapped as it is drawn.
 * Enter commits and asks for the next line; Backspace in an empty field asks
 * to remove it; the arrows, Tab and their modifiers move through the list.
 */
export function FieldEditor({
  placement,
  initial,
  label,
  placeholder,
  marker,
  fontSize,
  bold,
  ...on
}: {
  placement: Placement;
  initial: string;
  label: string;
  placeholder?: string;
  /** Draw an empty task box before the field: a new row looks like the rows above it. */
  marker?: boolean;
  fontSize: number;
  bold?: boolean;
} & FieldActions) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const [value, setValue] = useState(initial);
  useAutoHeight(ref);
  const done = useOnce((go: () => void) => go());

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  return (
    <div
      style={frame(placement)}
      data-testid="object-field"
      className={marker ? 'flex items-start gap-2 rounded bg-surface pl-[3px]' : undefined}
    >
      {marker ? (
        <span
          aria-hidden
          className="mt-[3px] box-border size-4 flex-none rounded border-[1.5px] border-ink-dim"
        />
      ) : null}
      <textarea
        ref={ref}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        rows={1}
        spellCheck={false}
        // One line of text: a newline typed or pasted is never kept.
        onChange={(e) => setValue(e.target.value.replace(/[\r\n]+/g, ' '))}
        onPaste={(e) => {
          const text = e.clipboardData.getData('text/plain');
          if (!on.onPasteLines || !/[\r\n]/.test(text.trim())) return;
          e.preventDefault();
          const el = e.currentTarget;
          const lines = value.slice(0, el.selectionStart) + text + value.slice(el.selectionEnd);
          done(() => on.onPasteLines?.(lines));
        }}
        onKeyDown={(e) => {
          const el = e.currentTarget;
          const mod = e.metaKey || e.ctrlKey;
          const dir = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
          if (e.key === 'Enter' && mod) {
            e.preventDefault();
            on.onToggle?.(value);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            done(() => on.onEnter(value));
          } else if (e.key === 'Escape') {
            e.preventDefault();
            done(() => on.onDone(value));
          } else if (e.key === 'Backspace' && value === '' && on.onBackspaceEmpty) {
            e.preventDefault();
            done(() => on.onBackspaceEmpty?.());
          } else if (dir && e.altKey && on.onReorder) {
            e.preventDefault();
            on.onReorder(dir, value);
          } else if (dir && !e.shiftKey && on.onMove && atEdge(el, dir)) {
            e.preventDefault();
            done(() => on.onMove?.(dir, value));
          } else if (e.key === 'Tab') {
            // Tab stays in the list rather than leaving for the toolbar.
            e.preventDefault();
            if (on.onMove) done(() => on.onMove?.(e.shiftKey ? -1 : 1, value));
          }
        }}
        onBlur={() => done(() => on.onDone(value))}
        style={{ fontSize, fontWeight: bold ? 600 : 400 }}
        className="block w-full resize-none overflow-hidden rounded border border-accent bg-surface-raised px-1 py-0 text-ink leading-[1.35] outline-none placeholder:text-ink-disabled"
      />
    </div>
  );
}

/**
 * A checklist before it exists (canvas/checklists): a card with a title and a
 * first task to type. Nothing is made until something is typed, so walking
 * away leaves nothing behind. `onCreate` gets the title and the tasks typed or
 * pasted; it is called at most once.
 */
export function ChecklistDraft({
  placement,
  onCreate,
  onCancel,
}: {
  placement: Placement;
  onCreate: (title: string, tasks: string, next: 'task' | 'stop') => void;
  onCancel: () => void;
}) {
  const box = useRef<HTMLFieldSetElement | null>(null);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const taskRef = useRef<HTMLTextAreaElement | null>(null);
  const [title, setTitle] = useState('');
  const [task, setTask] = useState('');
  useAutoHeight(titleRef);
  useAutoHeight(taskRef);
  const finish = useOnce((go: () => void) => go());
  const stop = () =>
    finish(() => (title.trim() || task.trim() ? onCreate(title, task, 'stop') : onCancel()));

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const field =
    'block w-full resize-none overflow-hidden bg-transparent p-0 text-ink leading-[1.35] outline-none placeholder:text-ink-disabled';
  const paste = (e: ClipboardEvent<HTMLTextAreaElement>, into: 'title' | 'task') => {
    const text = e.clipboardData.getData('text/plain');
    if (!/[\r\n]/.test(text.trim())) return;
    e.preventDefault();
    // A list pasted into the title: its first line names the list, the rest are tasks.
    if (into === 'title' && !title.trim()) {
      const [first = '', ...rest] = text.trim().split(/\r\n|\r|\n/);
      finish(() => onCreate(first.replace(/^#+\s*/, ''), rest.join('\n'), 'task'));
    } else finish(() => onCreate(title, `${task}${text}`, 'task'));
  };

  return (
    <fieldset
      ref={box}
      style={frame(placement)}
      data-testid="checklist-draft"
      aria-label="New checklist"
      className="min-w-0 rounded-md border border-accent bg-surface px-3 py-2.5"
      onBlur={(e) => {
        if (!box.current?.contains(e.relatedTarget as Node | null)) stop();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          stop();
        }
      }}
    >
      <textarea
        ref={titleRef}
        aria-label="Checklist title"
        placeholder="Checklist title"
        value={title}
        rows={1}
        spellCheck={false}
        onChange={(e) => setTitle(e.target.value.replace(/[\r\n]+/g, ' '))}
        onPaste={(e) => paste(e, 'title')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
            e.preventDefault();
            taskRef.current?.focus();
          }
        }}
        style={{ fontSize: 17, fontWeight: 600 }}
        className={field}
      />
      <div className="mt-2 flex items-start gap-2">
        <span
          aria-hidden
          className="mt-[2px] box-border size-4 flex-none rounded border-[1.5px] border-ink-dim"
        />
        <textarea
          ref={taskRef}
          aria-label="New task"
          placeholder="Add a task"
          value={task}
          rows={1}
          spellCheck={false}
          onChange={(e) => setTask(e.target.value.replace(/[\r\n]+/g, ' '))}
          onPaste={(e) => paste(e, 'task')}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (task.trim()) finish(() => onCreate(title, task, 'task'));
              else stop();
            } else if (
              e.key === 'ArrowUp' ||
              (e.key === 'Tab' && e.shiftKey) ||
              (e.key === 'Backspace' && task === '')
            ) {
              e.preventDefault();
              titleRef.current?.focus();
            } else if (e.key === 'Tab') e.preventDefault();
          }}
          style={{ fontSize: 15 }}
          className={field}
        />
      </div>
    </fieldset>
  );
}

/**
 * The states a status chip offers (canvas/note-status): a short menu under
 * the chip. Choosing one calls `onPick`; Escape or leaving it closes it.
 */
export function StatusMenu({
  placement,
  states,
  onPick,
  onDone,
}: {
  placement: Placement;
  states: readonly { readonly state: string; readonly label: string }[];
  onPick: (state: string) => void;
  onDone: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const done = useOnce((state?: string) => (state ? onPick(state) : onDone()));
  useEffect(() => {
    ref.current?.querySelector('button')?.focus();
  }, []);
  return (
    <div
      ref={ref}
      role="menu"
      aria-label="Change status"
      data-testid="status-menu"
      style={{ ...frame(placement), width: 'auto' }}
      className="flex flex-col rounded border border-line-strong bg-surface-raised py-1 text-[12px] text-ink"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          done();
        }
      }}
      onBlur={(e) => {
        if (!ref.current?.contains(e.relatedTarget as Node | null)) done();
      }}
    >
      {states.map((s) => (
        <button
          key={s.state}
          type="button"
          role="menuitem"
          className="px-3 py-0.5 text-left hover:bg-surface-sunken focus-visible:bg-surface-sunken focus-visible:outline-none"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => done(s.state)}
        >
          {s.label}
        </button>
      ))}
    </div>
  );
}

/** One task row of a selected checklist, in the card's layout units. */
export interface Row {
  readonly taskId: string;
  readonly top: number;
  readonly bottom: number;
}

/** The card as the canvas draws it, to stand in for the picture while a task is dragged. */
export interface LiveCard {
  readonly placement: Placement;
  readonly html: string;
  readonly css: string;
  /** Its drawn height, in layout units: a folded card stays folded. */
  readonly height: number;
}

/** How long rows take to make room, and a dropped task to settle. */
const SLIDE_MS = 160;

/** A row's place in the live card, in layout units. */
interface Slot {
  readonly top: number;
  readonly height: number;
}

/**
 * Where each row is drawn while one is dragged `dy` layout units from where it
 * was: the dragged one follows the pointer, and every row it has passed slides
 * one place towards where it came from. Pure, so the rule is a unit test.
 */
export function dragLayout(
  slots: readonly Slot[],
  from: number,
  dy: number,
): { index: number; offsets: number[] } {
  const dragged = slots[from];
  if (!dragged) return { index: from, offsets: slots.map(() => 0) };
  const next = slots[from + 1] ?? slots[from - 1];
  const gap = next
    ? Math.abs(next.top - dragged.top) - (next.top > dragged.top ? dragged.height : next.height)
    : 0;
  const step = dragged.height + gap;
  const centre = dragged.top + dragged.height / 2 + dy;
  // Its index in the list without it: how many others' middles it is below.
  const index = slots.filter((s, i) => i !== from && s.top + s.height / 2 < centre).length;
  const offsets = slots.map((_, i) => {
    if (i === from) return dy;
    if (from < i && i <= index) return -step;
    if (index <= i && i < from) return step;
    return 0;
  });
  return { index, offsets };
}

/** Where a dragged row ends up when dropped at `index`: on top of the slot it takes. */
function settledOffset(slots: readonly Slot[], from: number, index: number): number {
  const a = slots[from];
  const b = slots[index];
  if (!a || !b) return 0;
  return index > from ? b.top + b.height - a.height - a.top : b.top - a.top;
}

/**
 * What a selected checklist offers beside itself: a grip on each task to drag
 * it to another place, and an "Add task" button under the card. DOM over the
 * canvas, like the editors, so the drawn checklist stays a picture. While a
 * task is dragged, a live copy of the card covers the picture so its rows can
 * move: the task follows the pointer and the others slide out of its way.
 */
export function ChecklistHandles({
  rows,
  card,
  onMove,
  onAdd,
}: {
  rows: readonly Row[];
  card: LiveCard;
  onMove: (taskId: string, index: number) => void;
  onAdd: () => void;
}) {
  type Drag = {
    readonly taskId: string;
    readonly from: number;
    readonly startX: number;
    readonly startY: number;
    readonly dy: number;
    /** The card as it was when the drag began: the copy must not reorder under the pointer. */
    readonly html: string;
    /** Dropped: the row is settling into `index`, and the copy goes once the canvas has caught up. */
    readonly settling?: number;
  };
  const [drag, setDrag] = useState<Drag | null>(null);
  const live = useRef<HTMLDivElement | null>(null);
  const slots = useRef<Slot[]>([]);
  const zoom = card.placement.zoom;
  // Handles are laid out in the card's frame, so they scale with it; this keeps
  // them between 0.6 and 1.5 times their size on screen whatever the zoom.
  const size = Math.min(1.5, Math.max(0.6, zoom)) / zoom;
  const turn = (card.placement.rotation * Math.PI) / 180;
  /** A pointer movement on screen, along the card's own downward axis, in layout units. */
  const along = (dx: number, dy: number) => (dy * Math.cos(turn) - dx * Math.sin(turn)) / zoom;

  // Measured once the copy is up, in layout units (offsetTop ignores the scale).
  useLayoutEffect(() => {
    const items = live.current?.querySelectorAll<HTMLElement>('li[data-task]');
    if (!drag || !items) return;
    if (slots.current.length !== items.length)
      slots.current = [...items].map((li) => ({ top: li.offsetTop, height: li.offsetHeight }));
    const settling = drag.settling;
    const offsets =
      settling === undefined
        ? dragLayout(slots.current, drag.from, drag.dy).offsets
        : slots.current.map((_, i) =>
            i === drag.from
              ? settledOffset(slots.current, drag.from, settling)
              : dragLayout(
                  slots.current,
                  drag.from,
                  settledOffset(slots.current, drag.from, settling),
                ).offsets[i],
          );
    items.forEach((li, i) => {
      const lifted = i === drag.from;
      li.style.transform = `translateY(${offsets[i] ?? 0}px)`;
      // The dragged row tracks the pointer exactly until it is let go.
      li.style.transition =
        lifted && settling === undefined ? 'none' : `transform ${SLIDE_MS}ms ease-out`;
      if (lifted) {
        li.style.position = 'relative';
        li.style.zIndex = '1';
        li.style.borderRadius = '4px';
        li.style.background = 'var(--color-surface-raised)';
        li.style.outline = '1px solid var(--color-line-strong)';
      }
    });
  });

  const drop = (d: Drag) => {
    const { index } = dragLayout(slots.current, d.from, d.dy);
    if (index === d.from) {
      setDrag(null);
      return;
    }
    setDrag({ ...d, settling: index });
    // Commit now; keep the copy until the row has settled and the canvas has
    // drawn the new order under it, so nothing jumps back for a frame.
    onMove(d.taskId, index);
    setTimeout(() => setDrag(null), SLIDE_MS + 120);
  };

  return (
    // One frame for everything: placed, turned and scaled as the card is.
    <div className="pointer-events-none" style={frame(card.placement)}>
      {drag ? (
        <div aria-hidden>
          <style>{card.css}</style>
          <div
            ref={live}
            className="vo"
            style={{ width: card.placement.width, height: card.height, overflow: 'hidden' }}
            // biome-ignore lint/security/noDangerouslySetInnerHtml: checklistHtml escapes every value (checklist-html.test.ts)
            dangerouslySetInnerHTML={{ __html: drag.html }}
          />
        </div>
      ) : null}
      {rows.map((r, i) => (
        <button
          key={r.taskId}
          type="button"
          aria-label="Drag to reorder"
          title="Drag to reorder (⌥↑/↓ while editing)"
          data-testid="task-grip"
          className="pointer-events-auto absolute flex cursor-grab touch-none items-center justify-center rounded text-ink-dim hover:bg-surface-raised hover:text-ink active:cursor-grabbing"
          style={{
            // In the card's gutter, left of the task boxes, clear of the resize handle.
            left: 7,
            top: r.top,
            width: 14 * size,
            height: Math.max(14 * size, r.bottom - r.top),
            fontSize: 11 * size,
            letterSpacing: -2,
            // While a task moves, the grips would hang where the rows were.
            opacity: drag ? 0 : 1,
          }}
          onPointerDown={(e) => {
            if (drag) return;
            e.preventDefault();
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            slots.current = [];
            setDrag({
              taskId: r.taskId,
              from: i,
              startX: e.clientX,
              startY: e.clientY,
              dy: 0,
              html: card.html,
            });
          }}
          onPointerMove={(e) => {
            if (drag?.taskId === r.taskId && drag.settling === undefined)
              setDrag({ ...drag, dy: along(e.clientX - drag.startX, e.clientY - drag.startY) });
          }}
          onPointerUp={() => {
            if (drag?.taskId === r.taskId && drag.settling === undefined) drop(drag);
          }}
          onPointerCancel={() => drag?.settling === undefined && setDrag(null)}
        >
          ⋮⋮
        </button>
      ))}
      <button
        type="button"
        data-testid="add-task"
        className="pointer-events-auto absolute rounded px-1.5 py-0.5 text-ink-dim hover:bg-surface-raised hover:text-ink"
        style={{ left: 4, top: card.height + 4 * size, fontSize: 12 * size }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={onAdd}
      >
        + Add task
      </button>
    </div>
  );
}
