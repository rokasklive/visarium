/** A program's live body: its kit HTML in a shadow root, with the controls working. No iframe, no app code. */
import type { CanvasDocument, CanvasItem } from '@visarium/canvas-core';
import { useEffect, useRef, useState } from 'react';
import { appInputs } from '~/api/boards';
import { cleanCard, kitCss, kitVars, scoped } from '../objects/app-card';
import { esc } from './library';
import { runProgram } from './run';

/** Makes `old`'s children `next`'s, keeping elements that stay: a control being dragged, the focus. */
function morph(old: ParentNode & Node, next: ParentNode & Node) {
  const want = [...next.childNodes];
  while (old.childNodes.length > want.length) old.lastChild?.remove();
  want.forEach((n, i) => {
    const o = old.childNodes[i];
    if (!o) old.append(n);
    else if (o.nodeName !== n.nodeName) o.replaceWith(n);
    else if (o instanceof Element && n instanceof Element) {
      for (const a of [...o.attributes]) if (!n.hasAttribute(a.name)) o.removeAttribute(a.name);
      for (const a of n.attributes)
        if (o.getAttribute(a.name) !== a.value) o.setAttribute(a.name, a.value);
      if (o instanceof HTMLInputElement && n instanceof HTMLInputElement && o.value !== n.value)
        o.value = n.value;
      morph(o, n);
    } else if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue;
  });
}

export function LangBody({
  item,
  doc,
  boardId,
  inputsTick,
  waiting,
  active,
  onLiteral,
  onHeight,
}: {
  item: CanvasItem;
  doc: CanvasDocument;
  boardId: string;
  inputsTick: number;
  /** It has never run, for want of inputs: what it says is not an error. */
  waiting: boolean;
  active: boolean;
  /** A control was set by hand: kept with the app, which then reruns. */
  onLiteral: (name: string, value: number) => void;
  /** How tall it draws, in px, whenever that changes. */
  onHeight?: (height: number) => void;
}) {
  const host = useRef<HTMLDivElement | null>(null);
  const [inputs, setInputs] = useState<Record<string, unknown>>();
  /** What controls are set to, until the board says the same. */
  const [moved, setMoved] = useState<Record<string, unknown>>({});
  const source = item.content.kind === 'app' ? item.content.html : '';
  const set = useRef(onLiteral);
  set.current = onLiteral;
  const tab = useRef(0);
  tab.current = active ? 0 : -1;

  useEffect(() => {
    const el = host.current;
    if (!el || el.shadowRoot) return;
    const root = el.attachShadow({ mode: 'open' });
    root.innerHTML = '<style></style><div class="vk-html"><div class="vk-body"></div></div>';
    const moves = (e: Event) => {
      const t = e.target as HTMLInputElement;
      const name = t.dataset?.set;
      if (!name) return;
      setMoved((m) => ({ ...m, [name]: Number(t.value) }));
      if (e.type === 'change') set.current(name, Number(t.value));
    };
    root.addEventListener('input', moves);
    root.addEventListener('change', moves);
    // What happens inside is the app's, as in a frame: the board neither drags,
    // zooms nor nudges for it. Escape is still the board's.
    for (const type of ['pointerdown', 'wheel', 'dblclick'])
      el.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') e.stopPropagation();
    });
  }, []);

  const heightRef = useRef(onHeight);
  heightRef.current = onHeight;
  useEffect(() => {
    const page = host.current?.shadowRoot?.querySelector<HTMLElement>('.vk-html');
    const body = page?.querySelector<HTMLElement>('.vk-body');
    if (!page || !body) return;
    // What the content needs, unscaled by the zoom, not the page's box: that is at least the card's.
    const need = () => {
      const s = getComputedStyle(page);
      return body.offsetHeight + parseFloat(s.paddingTop) + parseFloat(s.paddingBottom);
    };
    const o = new ResizeObserver(() => heightRef.current?.(need()));
    o.observe(body);
    return () => o.disconnect();
  }, []);

  // Out of the keyboard's way until its app is selected; a screen reader still reads it.
  useEffect(() => {
    for (const c of host.current?.shadowRoot?.querySelectorAll<HTMLElement>('[data-set]') ?? [])
      c.tabIndex = active ? 0 : -1;
  }, [active]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: inputsTick is the trigger
  useEffect(() => {
    let current = true;
    void appInputs(boardId, item.id).then(
      (v) => {
        if (!current) return;
        setInputs(v);
        setMoved({});
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [inputsTick, boardId, item.id]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: inputsTick stands for the links
  useEffect(() => {
    const root = host.current?.shadowRoot;
    if (!root || !inputs) return;
    let current = true;
    void Promise.all([runProgram(source, { ...inputs, ...moved }), kitCss()]).then(
      async ([r, css]) => {
        const html = r.errors.length
          ? `<div class="notice${waiting ? '' : ' is-bad'}">${r.errors.map(esc).join('<br>')}</div>`
          : await cleanCard(r.html);
        if (!current) return;
        const style = `.vk-html{${kitVars()}min-height:100%}${scoped(css)}`;
        const sheet = root.querySelector('style');
        if (sheet && sheet.textContent !== style) sheet.textContent = style;
        const body = root.querySelector('.vk-body');
        const next = document.createElement('div');
        next.innerHTML = html;
        // A linked value is its source's to change.
        const linked = new Set(
          [...doc.links()]
            .filter((l) => l.linkType === 'feeds' && l.to.itemId === item.id)
            .map((l) => l.name),
        );
        for (const c of next.querySelectorAll<HTMLInputElement>('[data-set]')) {
          c.toggleAttribute('disabled', linked.has(c.dataset.set));
          c.tabIndex = tab.current;
        }
        if (body) morph(body, next);
      },
    );
    return () => {
      current = false;
    };
  }, [source, inputs, moved, waiting, inputsTick, doc, item.id]);

  return (
    <div
      ref={host}
      data-testid="app-lang"
      tabIndex={active ? 0 : -1}
      className={`block min-h-0 w-full flex-1 overflow-auto bg-surface ${active ? 'pointer-events-auto' : ''}`}
    />
  );
}
