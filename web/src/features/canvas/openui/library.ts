/**
 * What an app program (openspec canvas-apps-openui) may draw and compute with.
 * Each component has a schema and draws itself as a string of app-kit HTML: the
 * same string is the live view and the card at rest. Everything from the
 * program passes through `esc` or a number; a program cannot write markup. The
 * agents' reference is generated from this file (reference.test.ts).
 */
import { createLibrary, defineComponent, defineFunction } from '@openuidev/lang-core';
import { z } from 'zod/v4';
import { isNumeric, numeric, show, Wrong } from './values';

// No `new Function` under the board's CSP.
z.config({ jitless: true });

export type Props = Record<string, unknown>;
/** An evaluated component. */
export interface Element {
  element: true;
  typeName: string;
  props: Props;
}
export const isElement = (v: unknown): v is Element =>
  typeof v === 'object' && v !== null && (v as Element).element === true;
/** A `$variable` a control sets, and what it is now. */
interface Bound {
  target: string;
  value: unknown;
}
// biome-ignore lint/suspicious/noExplicitAny: each component reads the props its own schema checked
type Draw = (p: any, child: (v: unknown) => string) => string;

interface Def {
  about: string;
  props: z.ZodObject;
  draw: Draw;
  /** The prop a control sets. */
  sets?: string;
}

export const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );
const flat = (v: unknown): unknown[] =>
  Array.isArray(v) ? v.flat(Number.POSITIVE_INFINITY) : v == null ? [] : [v];
const fmt = (v: unknown, d = 2) =>
  typeof v === 'number'
    ? v.toLocaleString('en-US', { maximumFractionDigits: d })
    : String(v ?? '–');
/** A coordinate, short. */
const n2 = (v: number) => Math.round(v * 100) / 100;
const series = (i: number) => `series-${i + 1}`;
const legend = (names: unknown[]) =>
  `<ul class="legend">${names.map((n, i) => `<li class="${series(i)}"><span class="swatch"></span>${esc(n)}</li>`).join('')}</ul>`;
const svg = (label: string, height: number, marks: string) =>
  `<svg class="chart" role="img" aria-label="${esc(label)}" viewBox="0 0 ${W} ${n2(height)}">${marks}</svg>`;
/** The parts of a list that must all be one component. */
const only = (v: unknown, typeName: string, where: string): Props[] =>
  flat(v).map((e) => {
    if (!isElement(e) || e.typeName !== typeName)
      throw new Wrong(`${where} takes ${typeName}(…), not ${isElement(e) ? e.typeName : show(e)}`);
    return e.props;
  });
/** A part drawn by what holds it, never on its own. */
const part = (typeName: string, where: string) => () => {
  throw new Wrong(`${typeName} goes in ${where}`);
};

const any = z.any();
const value = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const values = z.array(value);

const W = 320;
const H = 160;
const LEFT = 36;
const BOTTOM = 20;
/** The board's chart palette has six colours; a seventh series folds into "Other". */
const PALETTE = 6;
const ROWS = 200;

interface Data {
  name: string;
  values: number[];
}
function data(p: Props, where: string): Data[] {
  const labels = p.labels as unknown[];
  const all = only(p.series, 'Series', where).map((s) => {
    const vs = s.values as unknown[];
    if (vs.length !== labels.length)
      throw new Wrong(
        `${where} has ${labels.length} labels, but Series ${show(s.name)} has ${vs.length} values`,
      );
    return { name: String(s.name), values: vs.map((v) => numeric(v, `Series ${show(s.name)}`)) };
  });
  if (all.length <= PALETTE) return all;
  const rest = all.slice(PALETTE - 1);
  return [
    ...all.slice(0, PALETTE - 1),
    {
      name: 'Other',
      values: labels.map((_, i) => rest.reduce((a, s) => a + (s.values[i] as number), 0)),
    },
  ];
}

function chart(
  kind: string,
  p: Props,
  marks: (s: Data[], y: (v: number) => number, step: number) => string,
) {
  const labels = p.labels as unknown[];
  const all = data(p, kind);
  const target = p.target as number | undefined;
  const every = [0, ...(target == null ? [] : [target]), ...all.flatMap((s) => s.values)];
  const low = Math.min(...every);
  const high = Math.max(...every);
  const span = high - low || 1;
  const plot = H - BOTTOM - 8;
  const y = (v: number) => n2(8 + ((high - v) / span) * plot);
  const step = (W - LEFT) / Math.max(1, labels.length);
  const axes = [0, 0.5, 1]
    .map((f) => {
      const v = low + f * span;
      return `<line class="grid" x1="${LEFT}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text x="${LEFT - 6}" y="${y(v) + 4}" text-anchor="end">${esc(fmt(v, 1))}</text>`;
    })
    .join('');
  const zero = `<line class="axis" x1="${LEFT}" x2="${W}" y1="${y(0)}" y2="${y(0)}"/>`;
  const goal =
    target == null
      ? ''
      : `<line class="line" x1="${LEFT}" x2="${W}" y1="${y(target)}" y2="${y(target)}" stroke-dasharray="4 3"/>`;
  // As many characters of each label as its step has room for.
  const room = Math.max(1, Math.floor(step / 7));
  const names = labels
    .map(
      (l, i) =>
        `<text x="${n2(LEFT + (i + 0.5) * step)}" y="${H - 4}" text-anchor="middle">${esc(String(l ?? '').slice(0, room))}<title>${esc(l)}</title></text>`,
    )
    .join('');
  const says = `${kind === 'BarChart' ? 'Bar' : 'Line'} chart of ${all.map((s) => s.name).join(', ')}, ${labels.length} points${labels.length ? ` from ${labels[0]} to ${labels.at(-1)}` : ''}${target == null ? '' : `, target ${fmt(target)}`}`;
  return (
    svg(says, H, `${axes}${zero}${marks(all, y, step)}${goal}${names}`) +
    (all.length > 1 ? legend(all.map((s) => s.name)) : '')
  );
}

// One object each: a schema two components share is read as one component.
const chartProps = () =>
  z.object({
    labels: values,
    series: z.array(any),
    target: z.number().optional(),
  });

export const DEFS: Record<string, Def> = {
  App: {
    about:
      'The app: `body` is drawn top to bottom, `outputs` is an object other apps read, `summary` one line about the result, `tasks` the checklist tasks it sets',
    props: z.object({
      body: z.array(any),
      outputs: z.record(z.string(), any),
      summary: z.string().optional(),
      tasks: z.array(any).optional(),
    }),
    draw: (p, c) => `<div class="stack">${flat(p.body).map(c).join('')}</div>`,
  },
  Row: {
    about: 'Children side by side',
    props: z.object({ items: z.array(any) }),
    draw: (p, c) => `<div class="grid">${flat(p.items).map(c).join('')}</div>`,
  },
  Heading: {
    about: 'A short heading',
    props: z.object({ text: value }),
    draw: (p) => `<h2>${esc(fmt(p.text))}</h2>`,
  },
  Text: {
    about: 'A line of text; muted for side notes',
    props: z.object({ text: value, muted: z.boolean().optional() }),
    draw: (p) => `<p${p.muted ? ' class="muted"' : ''}>${esc(fmt(p.text))}</p>`,
  },
  Figure: {
    about: 'A key number with its label and unit',
    props: z.object({ label: z.string(), value, unit: z.string().optional() }),
    draw: (p) =>
      `<div><span class="label">${esc(p.label)}</span><span class="figure">${esc(fmt(p.value))}${p.unit ? `<span class="unit">${esc(p.unit)}</span>` : ''}</span></div>`,
  },
  Badge: {
    about: 'A status word',
    props: z.object({ text: z.string(), status: z.enum(['good', 'pending', 'bad']) }),
    draw: (p) => `<div><span class="badge is-${p.status}">${esc(p.text)}</span></div>`,
  },
  Notice: {
    about: 'A message the app owes the person',
    props: z.object({ text: z.string(), bad: z.boolean().optional() }),
    draw: (p) => `<div class="notice${p.bad ? ' is-bad' : ''}">${esc(p.text)}</div>`,
  },
  Table: {
    about: 'A table of Col columns',
    props: z.object({ cols: z.array(any) }),
    draw: (p) => {
      const cols = only(p.cols, 'Col', 'Table') as { label: string; values: unknown[] }[];
      const right = cols.map(
        (c) => c.values.length > 0 && c.values.every((v) => typeof v === 'number'),
      );
      const cls = (i: number) => (right[i] ? ' class="num"' : '');
      const n = Math.max(0, ...cols.map((c) => c.values.length));
      const rows = Array.from(
        { length: Math.min(n, ROWS) },
        (_, r) =>
          `<tr>${cols.map((c, i) => `<td${cls(i)}>${esc(fmt(c.values[r]))}</td>`).join('')}</tr>`,
      ).join('');
      return `<table><thead><tr>${cols.map((c, i) => `<th${cls(i)}>${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>${n > ROWS ? `<p class="muted">and ${n - ROWS} more rows</p>` : ''}`;
    },
  },
  Col: {
    about: 'One column of a Table',
    props: z.object({ label: z.string(), values }),
    draw: part('Col', 'a Table'),
  },
  BarChart: {
    about: 'Grouped bars, with an optional target line',
    props: chartProps(),
    draw: (p) =>
      chart('BarChart', p, (all, y, step) => {
        const bar = Math.max(2, Math.min(18, (step - 8) / Math.max(1, all.length) - 2));
        return all
          .flatMap((s, k) =>
            s.values.map((v, i) => {
              const x = LEFT + i * step + (step - all.length * (bar + 2)) / 2 + k * (bar + 2);
              return `<rect class="mark ${series(k)}" x="${n2(x)}" y="${Math.min(y(v), y(0))}" width="${n2(bar)}" height="${n2(Math.abs(y(0) - y(v)))}" rx="2"><title>${esc(`${s.name}: ${fmt(v)}`)}</title></rect>`;
            }),
          )
          .join('');
      }),
  },
  LineChart: {
    about: 'Lines over ordered labels, with an optional target line',
    props: chartProps(),
    draw: (p) =>
      chart('LineChart', p, (all, y, step) =>
        all
          .map(
            (s, k) =>
              `<polyline class="line ${series(k)}" points="${s.values.map((v, i) => `${n2(LEFT + (i + 0.5) * step)},${y(v)}`).join(' ')}"/>`,
          )
          .join(''),
      ),
  },
  Series: {
    about: 'One named series of a chart: one value per label',
    props: z.object({ name: z.string(), values }),
    draw: part('Series', 'a BarChart or LineChart'),
  },
  Share: {
    about: 'Parts of a whole as one bar with a legend',
    props: z.object({ labels: values, values }),
    draw: (p) => {
      if (p.labels.length !== p.values.length)
        throw new Wrong(`Share has ${p.labels.length} labels, but ${p.values.length} values`);
      const vs: number[] = p.values.map((v: unknown) => numeric(v, 'Share'));
      if (vs.some((v) => v < 0)) throw new Wrong('Share has a negative part');
      let parts = vs.map((v, i) => ({ label: String(p.labels[i] ?? ''), v }));
      if (parts.length > PALETTE)
        parts = [
          ...parts.slice(0, PALETTE - 1),
          { label: 'Other', v: parts.slice(PALETTE - 1).reduce((a, x) => a + x.v, 0) },
        ];
      const total = vs.reduce((a, b) => a + b, 0) || 1;
      let x = 0;
      const bars = parts.map(({ v }, i) => {
        const w = (v / total) * W;
        const r = `<rect class="mark ${series(i)}" x="${n2(x)}" y="0" width="${n2(Math.max(0, w - 2))}" height="14" rx="2"/>`;
        x += w;
        return r;
      });
      const says = parts.map((q) => `${q.label} ${fmt(q.v)}`);
      return svg(`Shares: ${says.join(', ')}`, 14, bars.join('')) + legend(says);
    },
  },
  Cells: {
    about:
      'A grid of cols by rows equal spaces, the first `filled` of them taken: a capacity picture',
    props: z.object({
      cols: z.number().int().min(1).max(40),
      rows: z.number().int().min(1).max(40),
      filled: z.number().min(0),
    }),
    draw: (p) => {
      const u = W / p.cols;
      let s = '';
      for (let i = 0; i < p.cols * p.rows; i++) {
        const on = i < p.filled;
        s += `<rect class="mark${on ? ' series-1' : ''}" x="${n2((i % p.cols) * u + 1)}" y="${Math.floor(i / p.cols) * 22}" width="${n2(u - 2)}" height="20" rx="2"${on ? '' : ' opacity="0.25"'}/>`;
      }
      const all = p.cols * p.rows;
      return svg(`${fmt(Math.min(p.filled, all))} of ${all} spaces taken`, p.rows * 22, s);
    },
  },
  Plan: {
    about:
      'A plan drawn in your own units: Boxes inside an outline `width` by `height`, x from the left and y from the top. `rowLabel`, such as "U", numbers the rows from the bottom up, as a rack is',
    props: z.object({
      width: z.number().positive(),
      height: z.number().positive(),
      boxes: z.array(any),
      rowLabel: z.string().optional(),
    }),
    draw: (p) => {
      const left = p.rowLabel ? LEFT : 0;
      const u = (W - left) / p.width;
      const rows = p.rowLabel ? Math.ceil(p.height) : 0;
      if (rows > 100) throw new Wrong('a Plan with row labels is at most 100 high');
      // A rack's rows are lines of text high; any other plan keeps its proportions.
      const v = p.rowLabel ? 18 : u;
      const groups: string[] = [];
      let s = '';
      for (let r = 0; r < rows; r++)
        s += `<line class="grid" x1="${left}" x2="${W}" y1="${n2(p.height * v - r * v)}" y2="${n2(p.height * v - r * v)}"/><text x="${left - 6}" y="${n2(p.height * v - r * v - 5)}" text-anchor="end">${esc(p.rowLabel)}${r + 1}</text>`;
      s += `<rect class="axis" x="${left}" y="0" width="${W - left}" height="${n2(p.height * v)}"/>`;
      const names: string[] = [];
      for (const b of only(p.boxes, 'Box', 'Plan')) {
        const [x, y, w, h] = ['x', 'y', 'w', 'h'].map((k) => b[k] as number) as [
          number,
          number,
          number,
          number,
        ];
        const name = show(b.label);
        if (!(w > 0 && h > 0)) throw new Wrong(`Box ${name} has no size`);
        // A hair of tolerance: 0.1 + 0.2 still fits in 0.3.
        const e = 1e-9 * Math.max(p.width, p.height);
        if (x < -e || y < -e || x + w > p.width + e || y + h > p.height + e)
          throw new Wrong(
            `Box ${name} is outside the plan: x ${x} + ${w} and y ${y} + ${h}, in ${p.width} by ${p.height}`,
          );
        const g = b.group as string | undefined;
        if (g !== undefined && !groups.includes(g)) groups.push(g);
        // Past the palette, every further group shares the last colour, named Other.
        const colour = Math.min(g === undefined ? 0 : groups.indexOf(g), PALETTE - 1);
        const [px, py, pw, ph] = [left + x * u + 1, y * v + 1, w * u - 2, h * v - 2];
        s += `<rect class="mark ${series(colour)}" x="${n2(px)}" y="${n2(py)}" width="${n2(Math.max(1, pw))}" height="${n2(Math.max(1, ph))}" rx="3" fill-opacity="0.25"><title>${esc(b.label)}</title></rect><rect class="mark ${series(colour)}" x="${n2(px)}" y="${n2(py)}" width="${n2(Math.min(4, Math.max(1, pw)))}" height="${n2(Math.max(1, ph))}" rx="2"/>`;
        // In a rack, in the box's top row: no line between rows goes through it.
        const room = Math.floor((pw - 16) / 7);
        if (room > 0 && ph >= 12)
          s += `<text x="${n2(px + 10)}" y="${n2(py + (rows ? Math.min(ph, v - 2) : ph) / 2 + 4)}">${esc(String(b.label).slice(0, room))}</text>`;
        names.push(String(b.label));
      }
      const shown = groups.length > PALETTE ? [...groups.slice(0, PALETTE - 1), 'Other'] : groups;
      return (
        svg(
          `Plan, ${p.width} by ${p.height}, of ${names.join(', ') || 'nothing'}`,
          p.height * v + 1,
          s,
        ) + (shown.length > 1 ? legend(shown) : '')
      );
    },
  },
  Box: {
    about:
      'A labelled box of a Plan, in its units. Boxes of one `group` share a colour, named below the plan',
    props: z.object({
      label: value,
      x: z.number(),
      y: z.number(),
      w: z.number(),
      h: z.number(),
      group: z.string().optional(),
    }),
    draw: part('Box', 'a Plan'),
  },
  Slider: {
    about:
      'Sets a $variable by hand, declared on its own line with what it starts at ($discount = 10, then Slider("Discount", $discount, 0, 50, 5)); read it as $discount. The value is kept with the app and reruns it',
    props: z.object({
      label: z.string(),
      value: any,
      min: z.number(),
      max: z.number(),
      step: z.number().positive().optional(),
    }),
    sets: 'value',
    draw: (p) => {
      const { target, value: now } = p.value as Bound;
      const v = numeric(now, `Slider ${show(p.label)}`);
      return `<div class="field"><span class="label">${esc(p.label)} <span class="num">${esc(fmt(v))}</span></span><input type="range" aria-label="${esc(p.label)}" data-set="${esc(target.replace(/^\$/, ''))}" min="${p.min}" max="${p.max}" step="${p.step ?? 1}" value="${v}"></div>`;
    },
  },
  Task: {
    about: 'In App.tasks: sets task `id` of the checklist the app updates to done, or blocked',
    props: z.object({ id: z.string(), done: z.boolean() }),
    draw: part('Task', "App's tasks"),
  },
};

/** Whether `prop` of a component is a `$variable` it sets. */
export const isBound = (typeName: string, prop: string) =>
  Object.hasOwn(DEFS, typeName) && DEFS[typeName]?.sets === prop;

/** Checks props against a schema, naming what is wrong as `where`. */
function checked(schema: z.ZodObject, props: Props, where: string): Props {
  const ok = (k: string, v: unknown) => !!schema.shape[k]?.safeParse(v).success;
  const given = Object.fromEntries(
    Object.entries(props)
      .filter(([k, v]) => v != null || !ok(k, undefined))
      // A table's cells are text: "8" where a number goes is 8, and a year names a series.
      .map(([k, v]) => {
        if (ok(k, v)) return [k, v];
        if (isNumeric(v) && ok(k, Number(v))) return [k, Number(v)];
        if (typeof v === 'number' && ok(k, String(v))) return [k, String(v)];
        return [k, v];
      }),
  );
  const r = schema.safeParse(given);
  if (r.success) return r.data;
  const i = r.error.issues[0];
  const at = i?.path.reduce<unknown>(
    (v, k) => (v == null ? v : (v as Record<PropertyKey, unknown>)[k]),
    given,
  );
  throw new Wrong(`${where}: ${i?.path.join('.')} ${i?.message.toLowerCase()}, got ${show(at)}`);
}

/** An element's HTML, its props checked first. */
export function draw(v: unknown): string {
  if (Array.isArray(v)) return v.map(draw).join('');
  if (v == null || typeof v === 'boolean') return '';
  if (isElement(v)) {
    const def = Object.hasOwn(DEFS, v.typeName) ? DEFS[v.typeName] : undefined;
    if (!def) throw new Wrong(`there is no ${v.typeName}`);
    return def.draw(checkedElement(v).props, draw);
  }
  if (typeof v === 'object') throw new Wrong(`${show(v)} cannot be drawn: use a component`);
  return `<p>${esc(fmt(v))}</p>`;
}

/** An element with its props checked, and those of the elements it holds. */
export function checkedElement(v: Element): Element {
  const def = DEFS[v.typeName];
  if (!def) throw new Wrong(`there is no ${v.typeName}`);
  const deep = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(deep) : isElement(x) ? checkedElement(x) : x;
  const props = Object.fromEntries(Object.entries(v.props).map(([k, x]) => [k, deep(x)]));
  return { ...v, props: checked(def.props, props, v.typeName) };
}

const rows = z.array(z.record(z.string(), any));
const cell = (r: Props, key: string) => {
  if (!Object.hasOwn(r, key))
    throw new Wrong(`there is no "${key}" (there is: ${Object.keys(r).join(', ')})`);
  return r[key];
};
/** Keys no object may be given: they would reach its prototype. */
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

const fns = [
  defineFunction({
    name: 'GroupSum',
    description:
      "Sums `values` (one per row) by the rows' `key` field; [{key, value}], largest first",
    params: z.object({ rows, key: z.string(), values }),
    fn: ({ rows: rs, key, values: vs }) => {
      if (rs.length !== vs.length)
        throw new Wrong(`@GroupSum has ${rs.length} rows, but ${vs.length} values`);
      const m = new Map<string, number>();
      rs.forEach((r, i) => {
        const k = String(cell(r, key) ?? '');
        m.set(k, (m.get(k) ?? 0) + numeric(vs[i], '@GroupSum'));
      });
      return [...m].map(([k, v]) => ({ key: k, value: v })).sort((a, b) => b.value - a.value);
    },
  }),
  defineFunction({
    name: 'Columns',
    description:
      'The columns of any rows, less the one named `except`: [{name, values}], in table order. One Series for each charts a table without naming its columns',
    params: z.object({ rows, except: z.string().optional() }),
    fn: ({ rows: rs, except }) => {
      const names = Object.keys(rs[0] ?? {});
      if (except !== undefined && rs.length) cell(rs[0] as Props, except);
      return names
        .filter((n) => n !== except)
        .map((name) => ({ name, values: rs.map((r) => cell(r, name)) }));
    },
  }),
  defineFunction({
    name: 'Record',
    description: "An object from rows: each row's `key` field names its `value` field",
    params: z.object({ rows, key: z.string(), value: z.string() }),
    fn: ({ rows: rs, key, value: v }) => {
      const m = new Map<string, unknown>();
      for (const r of rs) {
        const k = String(cell(r, key) ?? '');
        if (RESERVED.has(k)) throw new Wrong(`@Record cannot use the key "${k}"`);
        if (m.has(k)) throw new Wrong(`@Record has the key "${k}" twice`);
        m.set(k, cell(r, v));
      }
      return Object.fromEntries(m);
    },
  }),
  defineFunction({
    name: 'Join',
    description: 'Joins a list into text',
    params: z.object({ items: values, separator: z.string().default(', ') }),
    fn: ({ items, separator }) => items.filter((i) => i != null).join(separator),
  }),
  defineFunction({
    name: 'Fixed',
    description: 'A number as text with that many decimals and thousands separators',
    params: z.object({ number: any, decimals: z.number().int().min(0).max(20).default(0) }),
    fn: ({ number, decimals }) =>
      numeric(number, '@Fixed').toLocaleString('en-US', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      }),
  }),
];

/** The functions, called with values in order. */
export const FNS: Record<string, { call: (args: unknown[]) => unknown }> = Object.fromEntries(
  fns.map((f) => [
    f.name,
    {
      call: (args: unknown[]) => {
        const params = f.params as unknown as z.ZodObject;
        const names = Object.keys(params.shape);
        if (args.length > names.length)
          throw new Wrong(`@${f.name} takes ${names.length} values, not ${args.length}`);
        const props = Object.fromEntries(args.map((a, i) => [names[i] as string, a]));
        return (f.fn as (p: Props) => unknown)(checked(params, props, `@${f.name}`));
      },
    },
  ]),
);

export const library = createLibrary({
  root: 'App',
  components: Object.entries(DEFS).map(([name, d]) =>
    defineComponent({ name, description: d.about, props: d.props, component: null }),
  ) as never,
  functions: fns as never,
});
