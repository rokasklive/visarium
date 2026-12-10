/**
 * Creating and editing objects by direct manipulation (specs: notes, diagrams,
 * checklists). The surface hands pointer events in as world points; this
 * decides what they mean and owns the in-place editors.
 *
 * Every change goes through the same operations as everything else: `commit`
 * (one undo step) for clicks, `doc.apply` plus one `history.record` for an
 * editing session that saved as it went (design D7).
 */

import {
  type Camera,
  type CanvasDocument,
  type CanvasHistory,
  type CanvasItem,
  type CanvasItemContent,
  type CanvasOperationBody,
  classifyText,
  hasSource,
  type ItemId,
  newItemId,
  type Task,
  type Vec2,
  type ViewportSize,
  worldToScreen,
} from '@visarium/canvas-core';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import { personName } from '~/api/boards';
import type { BoardRealtime } from '../realtime';
import {
  ChecklistDraft,
  ChecklistHandles,
  type FieldActions,
  FieldEditor,
  type Placement,
  SourceEditor,
  StatusMenu,
} from './editor';
import {
  createObject,
  hitAt,
  localToWorld,
  newTaskId,
  nextState,
  setTaskBox,
  taskBoxChecked,
  taskLines,
  toLayout,
  worldToLocal,
} from './interact';
import { checklistHtml, type LocalRect, laidWidth, liveObjectCss } from './layout';
import { noteStatus, STATES, statusLabel, withStatus } from './status';
import type { ObjectLayouts } from './store';

/** How long typing pauses before the source is saved: a closed tab loses less than this. */
const SAVE_AFTER_MS = 400;
/** The server's limit on an object's text (64 KiB), less room for a checklist's JSON. */
const MAX_TEXT = 60_000;

type Editing =
  | { readonly kind: 'source'; readonly itemId: ItemId }
  | { readonly kind: 'new-note'; readonly at: Vec2 }
  | { readonly kind: 'new-checklist'; readonly at: Vec2 }
  | { readonly kind: 'task'; readonly itemId: ItemId; readonly taskId: string }
  | { readonly kind: 'task-new'; readonly itemId: ItemId; readonly index: number }
  | { readonly kind: 'title'; readonly itemId: ItemId }
  | { readonly kind: 'status'; readonly itemId: ItemId };

export interface EditingDeps {
  readonly doc: CanvasDocument;
  readonly history: CanvasHistory;
  readonly objects: ObjectLayouts;
  readonly commit: (...bodies: CanvasOperationBody[]) => void;
  readonly redraw: () => void;
  readonly camera: Camera;
  readonly size: ViewportSize;
  readonly editable: boolean;
  readonly realtime: () => BoardRealtime | null;
  /** Resolves when everything posted so far is durable; the lock is released then. */
  readonly settled: () => Promise<void>;
  readonly select: (ids: ItemId[]) => void;
  readonly notify: (message: string) => void;
  readonly me: { readonly id: string; readonly displayName: string } | undefined;
}

export function useObjectEditing(d: EditingDeps) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const session = useRef<{
    itemId: ItemId;
    original: string;
    lastSent: string;
    timer?: ReturnType<typeof setTimeout>;
  } | null>(null);
  const deps = useRef(d);
  deps.current = d;

  const heldByOther = (id: ItemId) => d.realtime()?.heldByOther(id) !== undefined;
  const canEdit = (item: CanvasItem) => d.editable && !heldByOther(item.id);
  /** Our own stamp on a task change: shown at once, replaced by the server's. */
  const stamp = () => (d.me ? { by: d.me.id, at: new Date().toISOString() } : {});

  // --- source: notes and diagrams -----------------------------------------

  const saveSource = useCallback((text: string) => {
    const s = session.current;
    const { doc, redraw } = deps.current;
    if (!s || text === s.lastSent) return;
    const item = doc.item(s.itemId);
    if (!item || !hasSource(item.content)) return;
    if (text.length > MAX_TEXT) return; // finishSource says so; nothing half-saved
    // Not through history: these saves are one session, recorded once at the end.
    doc.apply({
      type: 'item.source',
      itemId: s.itemId,
      source: text,
      ...(item.revision !== undefined ? { baseRevision: item.revision } : {}),
    });
    s.lastSent = text;
    redraw();
  }, []);

  const openSource = (item: CanvasItem): boolean => {
    if (!hasSource(item.content) || !canEdit(item)) return false;
    d.realtime()?.acquire([item.id]);
    session.current = {
      itemId: item.id,
      original: item.content.source,
      lastSent: item.content.source,
    };
    d.select([item.id]);
    setEditing({ kind: 'source', itemId: item.id });
    return true;
  };

  const finishSource = (text: string) => {
    const s = session.current;
    if (!s) return;
    clearTimeout(s.timer);
    if (text.length > MAX_TEXT)
      d.notify('That is more text than one object holds (64 KB). The rest was not saved.');
    saveSource(text.slice(0, MAX_TEXT));
    if (s.lastSent !== s.original)
      d.history.record({ type: 'item.source', itemId: s.itemId, source: s.original });
    // A note whose text now opens a diagram becomes that diagram.
    convertIfDiagram(s.itemId);
    session.current = null;
    setEditing(null);
    const id = s.itemId;
    void d.settled().then(() => deps.current.realtime()?.release([id]));
  };

  /**
   * A note whose source now starts a Mermaid or PlantUML diagram is turned into
   * that diagram: same id, place, z-order, group and links, one undo step. Its
   * links are removed and put back around the swap because deleting an item
   * cascades them; taking them out as their own operations is what lets undo
   * return them (as `deleteItemsBodies` does).
   */
  const convertIfDiagram = (itemId: ItemId) => {
    const item = d.doc.item(itemId);
    if (item?.content.kind !== 'note') return;
    const content = classifyText(item.content.source);
    if (content.kind !== 'diagram') return;
    const links = d.doc.linksOf(itemId);
    d.commit(
      ...links.map((l): CanvasOperationBody => ({ type: 'link.delete', linkId: l.id })),
      { type: 'item.delete', itemId },
      {
        type: 'item.create',
        itemId,
        transform: item.transform,
        z: item.z,
        content,
        appearance: item.appearance,
        ...(item.groupId !== undefined ? { groupId: item.groupId } : {}),
      },
      ...links.map(
        (l): CanvasOperationBody => ({
          type: 'link.add',
          linkId: l.id,
          from: l.from,
          to: l.to,
          linkType: l.linkType,
        }),
      ),
    );
  };

  // --- creating ------------------------------------------------------------

  /** Pasted or dropped objects, cascading from one world point, then selected. */
  const place = (contents: readonly CanvasItemContent[], at: Vec2) => {
    const z = topZ(d.doc);
    const tooBig = contents.some(
      (c) => (hasSource(c) ? c.source.length : JSON.stringify(c).length) > MAX_TEXT,
    );
    if (tooBig) {
      d.notify('That is more text than one object holds (64 KB), so nothing was added.');
      return;
    }
    const bodies = contents.map((c, i) =>
      createObject(newItemId(), c, { x: at.x + i * 24, y: at.y + i * 24 }, z + i),
    );
    d.commit(...bodies);
    d.select(bodies.flatMap((b) => (b.type === 'item.create' ? [b.itemId] : [])));
  };

  const startNewNote = (at: Vec2) => {
    if (!d.editable) return;
    setEditing({ kind: 'new-note', at });
  };

  const finishNewNote = (at: Vec2, text: string) => {
    setEditing(null);
    // Left empty, nothing was made (spec). Typed text is classified exactly as
    // pasted text is: diagram source makes a diagram, task lines a checklist.
    if (text.trim()) place([classifyText(text)], at);
  };

  /** A starter flowchart where asked, with its source open to be written (canvas/context-menu). */
  const newDiagram = (at: Vec2) => {
    if (!d.editable) return;
    const itemId = newItemId();
    d.commit(
      createObject(
        itemId,
        { kind: 'diagram', lang: 'mermaid', source: 'flowchart LR\n  A --> B' },
        at,
        topZ(d.doc),
      ),
    );
    d.select([itemId]);
    const item = d.doc.item(itemId);
    if (item) openSource(item);
  };

  /** An app centred on a world point, selected: what "Add MCP app…" makes (canvas/app-sources). */
  const newApp = (content: CanvasItemContent, at: Vec2) => {
    if (!d.editable) return;
    const itemId = newItemId();
    // ponytail: one default size; an app fills whatever box it is given.
    const [width, height] = [360, 240];
    d.commit({
      type: 'item.create',
      itemId,
      transform: { x: at.x, y: at.y, width, height, rotation: 0 },
      z: topZ(d.doc),
      content,
    });
    d.select([itemId]);
  };

  // --- checklists ------------------------------------------------------------

  /**
   * A checklist to type at a world point: a draft card, title first, made only
   * once something is typed (canvas/checklists), so walking away leaves nothing.
   */
  const newChecklist = (at: Vec2) => {
    if (!d.editable) return;
    d.select([]);
    setEditing({ kind: 'new-checklist', at });
  };

  /** The draft, made real: its title and tasks, then the next task open if asked. */
  const createChecklist = (at: Vec2, title: string, lines: string, next: 'task' | 'stop') => {
    const tasks: Task[] = [];
    for (const line of taskLines(lines).slice(0, 200)) {
      tasks.push({
        id: newTaskId(tasks),
        text: line.text,
        state: line.done ? 'done' : 'todo',
        ...stamp(),
      });
    }
    const itemId = newItemId();
    const content = { kind: 'checklist' as const, title: title.trim().slice(0, 200), tasks };
    d.commit(createObject(itemId, content, at, topZ(d.doc)));
    d.select([itemId]);
    setEditing(next === 'task' ? { kind: 'task-new', itemId, index: tasks.length } : null);
  };

  const tasksOf = (itemId: ItemId): readonly Task[] => {
    const c = d.doc.item(itemId)?.content;
    return c?.kind === 'checklist' ? c.tasks : [];
  };

  const commitTaskText = (itemId: ItemId, taskId: string, text: string) => {
    const task = tasksOf(itemId).find((t) => t.id === taskId);
    if (!task) return;
    const trimmed = text.trim().slice(0, 500);
    if (!trimmed) d.commit({ type: 'task.remove', itemId, taskId });
    else if (trimmed !== task.text)
      d.commit({ type: 'task.set', itemId, taskId, text: trimmed, ...stamp() });
  };

  const commitTitle = (itemId: ItemId, text: string) => {
    const c = d.doc.item(itemId)?.content;
    const title = text.trim().slice(0, 200);
    if (c?.kind === 'checklist' && title !== c.title)
      d.commit({ type: 'checklist.title', itemId, title });
  };

  /** Pasted or typed lines as tasks at `index`, in one undo step. How many were added. */
  const addTasks = (itemId: ItemId, index: number, text: string): number => {
    const all = [...tasksOf(itemId)];
    const room = Math.max(0, 200 - all.length);
    const bodies: CanvasOperationBody[] = [];
    for (const [i, line] of taskLines(text).slice(0, room).entries()) {
      const task: Task = {
        id: newTaskId(all),
        text: line.text,
        state: line.done ? 'done' : 'todo',
        ...stamp(),
      };
      all.push(task);
      bodies.push({ type: 'task.add', itemId, task, index: index + i });
    }
    if (bodies.length) d.commit(...bodies);
    return bodies.length;
  };

  /** Edit the line at `index`: the title before the first task, a new one past the last. */
  const editLine = (itemId: ItemId, index: number) => {
    const tasks = tasksOf(itemId);
    const task = tasks[index];
    if (index < 0) setEditing({ kind: 'title', itemId });
    else if (task) setEditing({ kind: 'task', itemId, taskId: task.id });
    else setEditing({ kind: 'task-new', itemId, index: tasks.length });
  };

  /** One place up or down, keeping the task's id (and so its refs and links). */
  const moveTask = (itemId: ItemId, taskId: string, dir: -1 | 1) => {
    const tasks = tasksOf(itemId);
    const from = tasks.findIndex((t) => t.id === taskId);
    const to = from + dir;
    if (from < 0 || to < 0 || to >= tasks.length) return;
    d.commit({ type: 'task.move', itemId, taskId, index: to });
  };

  const toggleDone = (itemId: ItemId, taskId: string) => {
    const task = tasksOf(itemId).find((t) => t.id === taskId);
    if (task)
      d.commit({
        type: 'task.set',
        itemId,
        taskId,
        state: task.state === 'done' ? 'todo' : 'done',
        ...stamp(),
      });
  };

  /** The done tasks, gone in one undo step. */
  const clearDone = (itemId: ItemId) => {
    const done = tasksOf(itemId).filter((t) => t.state === 'done');
    if (done.length)
      d.commit(
        ...done.map((t): CanvasOperationBody => ({ type: 'task.remove', itemId, taskId: t.id })),
      );
  };

  /** Opens a checklist's title, a task, or a new task at an index (the menus' Rename, Edit, Add). */
  const openChecklist = (
    item: CanvasItem,
    at: { readonly title: true } | { readonly taskId: string } | { readonly index: number },
  ) => {
    if (item.content.kind !== 'checklist' || !canEdit(item)) return;
    d.select([item.id]);
    if ('title' in at) setEditing({ kind: 'title', itemId: item.id });
    else if ('taskId' in at) setEditing({ kind: 'task', itemId: item.id, taskId: at.taskId });
    else setEditing({ kind: 'task-new', itemId: item.id, index: at.index });
  };

  // --- pointer -------------------------------------------------------------

  /** The control of an object under a world point, with its rectangle in item units. */
  const controlAt = (item: CanvasItem, world: Vec2) => {
    const view = d.objects.view(item);
    if (!view) return undefined;
    const k = view.layout.width / item.transform.width;
    const hit = hitAt(
      view.layout,
      toLayout(item, view.layout, worldToLocal(item.transform, world)),
    );
    return hit ? { ...hit, rect: scaleRect(hit.rect, 1 / k) } : undefined;
  };

  /** A click on an object. True when it was a control, which the caller must not treat as a press on the item. */
  const click = (item: CanvasItem, world: Vec2, shift: boolean): boolean => {
    const hit = controlAt(item, world);
    if (!hit) return false;
    if (hit.kind === 'link') {
      window.open(hit.href, '_blank', 'noopener,noreferrer');
      return true;
    }
    if (!canEdit(item)) return true;
    const c = item.content;
    if (hit.kind === 'checkbox' && c.kind === 'note') {
      const source = setTaskBox(c.source, hit.index, !taskBoxChecked(c.source, hit.index));
      d.commit({
        type: 'item.source',
        itemId: item.id,
        source,
        ...(item.revision !== undefined ? { baseRevision: item.revision } : {}),
      });
    } else if (hit.kind === 'task-state' && c.kind === 'checklist') {
      const task = c.tasks.find((t) => t.id === hit.taskId);
      if (task) {
        d.commit({
          type: 'task.set',
          itemId: item.id,
          taskId: task.id,
          state: nextState(task.state, shift),
          ...stamp(),
        });
      }
    } else if (hit.kind === 'task-text') {
      setEditing({ kind: 'task', itemId: item.id, taskId: hit.taskId });
    } else if (hit.kind === 'title') {
      setEditing({ kind: 'title', itemId: item.id });
    } else if (hit.kind === 'status' && c.kind === 'note') {
      setEditing({ kind: 'status', itemId: item.id });
    }
    return true;
  };

  /** Double-click edits a note or diagram's source; a checklist's title. */
  const doubleClick = (item: CanvasItem): boolean => {
    if (hasSource(item.content)) return openSource(item);
    if (item.content.kind === 'checklist' && canEdit(item)) {
      setEditing({ kind: 'title', itemId: item.id });
      return true;
    }
    return false;
  };

  /** Over a task: who last changed it, and when (spec: shown only on request). */
  const hover = (item: CanvasItem | null, world: Vec2, screen: Vec2) => {
    const hit = item?.content.kind === 'checklist' ? controlAt(item, world) : undefined;
    const task =
      hit &&
      (hit.kind === 'task-state' || hit.kind === 'task-text') &&
      item?.content.kind === 'checklist'
        ? item.content.tasks.find((t) => t.id === hit.taskId)
        : undefined;
    // Over a marker it also says what a click does: the states are not obvious.
    const how =
      hit?.kind === 'task-state' && task && canEdit(item as CanvasItem)
        ? `${task.state === 'done' ? 'Click to reopen' : 'Click to mark done'} · ⇧-click blocked · right-click for more`
        : null;
    const who = task?.by
      ? `${credit(task, d.me, personName)} · ${task.state}${task.at ? ` · ${when(task.at)}` : ''}`
      : null;
    const text = [how, who].filter(Boolean).join('\n') || null;
    setTip((current) =>
      text === null
        ? null
        : current?.text === text && current.x === screen.x
          ? current
          : { text, x: screen.x, y: screen.y },
    );
  };

  // --- what is drawn over the canvas -------------------------------------------

  const placeAt = (item: CanvasItem, local: Vec2, width: number): Placement => {
    const at = worldToScreen(d.camera, d.size, localToWorld(item.transform, local));
    // A note with a text scale is edited at that scale (canvas/text-scaling):
    // the field is laid out at the width the text is, and drawn as large.
    const k = item.transform.width / laidWidth(item);
    return {
      left: at.x,
      top: at.y,
      rotation: (item.transform.rotation * 180) / Math.PI,
      zoom: d.camera.zoom * k,
      width: width / k,
    };
  };

  const fieldFor = (item: CanvasItem, rect: LocalRect | undefined, below = 0): Placement => {
    const x = (rect?.x ?? 0) - 3;
    return placeAt(item, { x, y: (rect?.y ?? 0) + below - 2 }, item.transform.width - x);
  };

  const rectOf = (
    item: CanvasItem,
    kind: 'task-text' | 'task-state' | 'title' | 'status',
    taskId?: string,
  ): LocalRect | undefined => {
    const view = d.objects.view(item);
    const hit = view?.layout.hits.find(
      (h) => h.kind === kind && (!taskId || ('taskId' in h && h.taskId === taskId)),
    );
    if (!hit || !view) return undefined;
    return scaleRect(hit.rect, item.transform.width / view.layout.width);
  };

  /**
   * A selected checklist's grips and Add task button, when it can be changed and
   * nothing is being typed or dragged (`hidden`).
   */
  const handles = (item: CanvasItem | undefined, hidden: boolean): ReactNode => {
    if (hidden || editing || !item || item.content.kind !== 'checklist' || !canEdit(item))
      return null;
    const view = d.objects.view(item);
    if (!view) return null;
    const k = item.transform.width / view.layout.width;
    const y = (local: number) => placeAt(item, { x: 0, y: local }, 0).top;
    const rows = item.content.tasks.flatMap((t) => {
      const r = view.layout.elements.get(t.id);
      // Past a fold the task is not drawn, so it has nothing to grip.
      if (!r || (r.y + r.height) * k > item.transform.height) return [];
      return [{ taskId: t.id, top: y(r.y * k), bottom: y((r.y + r.height) * k) }];
    });
    const origin = placeAt(item, { x: 0, y: 0 }, 0);
    const id = item.id;
    return (
      <ChecklistHandles
        key={`handles-${id}`}
        rows={rows}
        // In the card's gutter, left of the task boxes, clear of the resize handle.
        gripLeft={origin.left + 7 * d.camera.zoom * (item.transform.width / laidWidth(item))}
        add={{ left: origin.left + 4, top: y(item.transform.height) + 4 }}
        card={{
          placement: placeAt(item, { x: 0, y: 0 }, item.transform.width),
          html: checklistHtml(item.content.title, item.content.tasks),
          css: liveObjectCss(),
          height: item.transform.height / k,
        }}
        onMove={(taskId, index) => d.commit({ type: 'task.move', itemId: id, taskId, index })}
        onAdd={() => openChecklist(item, { index: tasksOf(id).length })}
      />
    );
  };

  let overlay: ReactNode = null;
  const e = editing;
  const item = e && 'itemId' in e ? d.doc.item(e.itemId) : undefined;
  if (e?.kind === 'source' && item && hasSource(item.content)) {
    overlay = (
      <SourceEditor
        key={`source-${item.id}`}
        placement={placeAt(item, { x: 0, y: 0 }, item.transform.width)}
        initial={item.content.source}
        label={item.content.kind === 'note' ? 'Note text' : 'Diagram source'}
        error={d.objects.view(item)?.error}
        onChange={(text) => {
          const s = session.current;
          if (!s) return;
          clearTimeout(s.timer);
          s.timer = setTimeout(() => saveSource(text), SAVE_AFTER_MS);
        }}
        onDone={finishSource}
      />
    );
  } else if (e?.kind === 'new-note') {
    const at = worldToScreen(d.camera, d.size, { x: e.at.x - 160, y: e.at.y });
    overlay = (
      <SourceEditor
        key="new-note"
        placement={{ left: at.x, top: at.y, rotation: 0, zoom: d.camera.zoom, width: 320 }}
        initial=""
        label="New note"
        onChange={() => {}}
        onDone={(text) => finishNewNote(e.at, text)}
      />
    );
  } else if (e?.kind === 'new-checklist') {
    const at = worldToScreen(d.camera, d.size, { x: e.at.x - 160, y: e.at.y });
    overlay = (
      <ChecklistDraft
        key="new-checklist"
        placement={{ left: at.x, top: at.y, rotation: 0, zoom: d.camera.zoom, width: 320 }}
        onCreate={(title, lines, next) => createChecklist(e.at, title, lines, next)}
        onCancel={() => setEditing(null)}
      />
    );
  } else if (e?.kind === 'task' && item?.content.kind === 'checklist') {
    const tasks = item.content.tasks;
    const task = tasks.find((t) => t.id === e.taskId);
    const index = tasks.findIndex((t) => t.id === e.taskId);
    if (task) {
      const id = item.id;
      overlay = (
        <FieldEditor
          key={`task-${id}-${task.id}`}
          placement={fieldFor(item, rectOf(item, 'task-text', task.id))}
          initial={task.text}
          label="Task"
          fontSize={15}
          onEnter={(text) => {
            commitTaskText(id, task.id, text);
            setEditing({ kind: 'task-new', itemId: id, index: index + 1 });
          }}
          onBackspaceEmpty={() => {
            d.commit({ type: 'task.remove', itemId: id, taskId: task.id });
            editLine(id, index - 1);
          }}
          onDone={(text) => {
            commitTaskText(id, task.id, text);
            setEditing(null);
          }}
          onMove={(dir, text) => {
            commitTaskText(id, task.id, text);
            // Emptied and left: it was removed, so the line after it moved up.
            const gone = !tasksOf(id).some((t) => t.id === task.id);
            editLine(id, index + (gone && dir > 0 ? 0 : dir));
          }}
          onReorder={(dir, text) => {
            commitTaskText(id, task.id, text);
            moveTask(id, task.id, dir);
          }}
          onToggle={(text) => {
            commitTaskText(id, task.id, text);
            toggleDone(id, task.id);
          }}
          onPasteLines={(lines) => {
            const [first, ...rest] = taskLines(lines);
            commitTaskText(id, task.id, first?.text ?? '');
            const n = addTasks(id, index + 1, rest.map((l) => l.text).join('\n'));
            editLine(id, index + n);
          }}
        />
      );
    }
  } else if (e?.kind === 'task-new' && item?.content.kind === 'checklist') {
    const tasks = item.content.tasks;
    const id = item.id;
    const before = tasks[e.index - 1];
    const above = before ? rectOf(item, 'task-text', before.id) : rectOf(item, 'title');
    const actions: FieldActions = {
      onEnter: (text) => {
        // Enter on an empty new line ends the list, as in any editor.
        if (addTasks(id, e.index, text))
          setEditing({ kind: 'task-new', itemId: id, index: e.index + 1 });
        else setEditing(null);
      },
      onBackspaceEmpty: () => editLine(id, e.index - 1),
      onDone: (text) => {
        addTasks(id, e.index, text);
        setEditing(null);
      },
      onMove: (dir, text) => {
        const n = addTasks(id, e.index, text);
        editLine(id, dir < 0 ? e.index - 1 + n : e.index + n);
      },
      onPasteLines: (lines) => {
        const n = addTasks(id, e.index, lines);
        setEditing({ kind: 'task-new', itemId: id, index: e.index + n });
      },
    };
    overlay = (
      <FieldEditor
        key={`task-new-${id}-${e.index}-${tasks.length}`}
        // Laid where the next row's box would be, with a box of its own.
        placement={fieldFor(
          item,
          above && { ...above, x: rectOf(item, 'task-state', tasks[0]?.id)?.x ?? 12 },
          above ? above.height + 6 : 0,
        )}
        initial=""
        label="New task"
        placeholder="Add a task"
        marker
        fontSize={15}
        {...actions}
      />
    );
  } else if (e?.kind === 'title' && item?.content.kind === 'checklist') {
    const id = item.id;
    overlay = (
      <FieldEditor
        key={`title-${id}`}
        placement={fieldFor(item, rectOf(item, 'title'))}
        initial={item.content.title}
        label="Checklist title"
        placeholder="Checklist title"
        fontSize={17}
        bold
        // Enter goes on to a new first task, as Enter at the end of any line does.
        onEnter={(text) => {
          commitTitle(id, text);
          setEditing({ kind: 'task-new', itemId: id, index: 0 });
        }}
        onDone={(text) => {
          commitTitle(id, text);
          setEditing(null);
        }}
        onMove={(dir, text) => {
          commitTitle(id, text);
          if (dir > 0) editLine(id, 0);
          else setEditing(null);
        }}
        onPasteLines={(lines) => {
          const [first = '', ...rest] = lines.split(/\r\n|\r|\n/);
          commitTitle(id, first.replace(/^#+\s*/, ''));
          const n = addTasks(id, 0, rest.join('\n'));
          setEditing({ kind: 'task-new', itemId: id, index: n });
        }}
      />
    );
  }

  if (e?.kind === 'status' && item?.content.kind === 'note') {
    const source = item.content.source;
    const status = noteStatus(source);
    const chip = rectOf(item, 'status');
    if (status && status.kind !== 'none') {
      const kind = status.kind;
      overlay = (
        <StatusMenu
          key={`status-${item.id}`}
          placement={fieldFor(item, chip, (chip?.height ?? 0) + 4)}
          states={STATES[kind]
            .filter((s) => s !== status.state)
            .map((state) => ({ state, label: statusLabel({ kind, state, raw: state }) }))}
          onPick={(state) => {
            const next = withStatus(source, state);
            // One ordinary source change: undone in one step, refused if stale.
            if (next !== undefined && next !== source)
              d.commit({
                type: 'item.source',
                itemId: item.id,
                source: next,
                ...(item.revision !== undefined ? { baseRevision: item.revision } : {}),
              });
            setEditing(null);
          }}
          onDone={() => setEditing(null)}
        />
      );
    }
  }

  // Not over a field being typed in: the tip would cover it.
  const tooltip =
    tip && !editing ? (
      <div
        role="tooltip"
        data-testid="object-tip"
        className="pointer-events-none absolute whitespace-pre-line rounded bg-surface-raised px-2 py-1 text-[11px] text-ink-dim tabular-nums"
        style={{ left: tip.x + 12, top: tip.y + 14 }}
      >
        {tip.text}
      </div>
    ) : null;

  return {
    editing: editing !== null,
    /** The item being edited in place, which the resize frame leaves alone. */
    editingId: editing && 'itemId' in editing ? editing.itemId : null,
    click,
    doubleClick,
    startNewNote,
    newChecklist,
    openChecklist,
    moveTask,
    clearDone,
    handles,
    newApp,
    newDiagram,
    place,
    hover,
    overlays: (
      <>
        {overlay}
        {tooltip}
      </>
    ),
  };
}

function scaleRect(r: LocalRect, k: number): LocalRect {
  return { x: r.x * k, y: r.y * k, width: r.width * k, height: r.height * k };
}

function topZ(doc: CanvasDocument): number {
  let z = 0;
  for (const item of doc.items()) z = Math.max(z, item.z);
  return z + 1;
}

/**
 * Who last changed a task: the person, or the agent that acted for them
 * (ADR-0031) — "Claude Code (agent) for Ada", so an agent's work is never
 * mistaken for the person's own.
 */
export function credit(
  stamp: { readonly by?: string | null; readonly byAgent?: string | null },
  me: { readonly id: string; readonly displayName: string } | undefined,
  personName: (id: string) => string | undefined,
): string {
  const person = stamp.by
    ? stamp.by === me?.id
      ? me.displayName
      : personName(stamp.by)
    : undefined;
  if (stamp.byAgent) return `${stamp.byAgent} (agent) for ${person ?? 'someone'}`;
  return person ?? 'Someone';
}

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
