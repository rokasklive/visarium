/**
 * Evaluates a parsed program, strictly. lang-core's own evaluator is made for
 * views: text in arithmetic, an absent field, a list times a list and a
 * division by zero all read as 0 there, two numeric cells added are joined as
 * text, and data shaped like its syntax tree is evaluated. An app's outputs
 * feed other apps, so here each of those ends the run. Where a program
 * evaluates at all, it means the same, but for `rows["field"]` on a list,
 * which reads the field of every row (there it is always the first row).
 */

import { type ASTNode, isElementNode } from '@openuidev/lang-core';
import { type Element, FNS, isBound } from './library';
import { isNumeric, numeric, show, Wrong } from './values';

export type Scope = Readonly<Record<string, unknown>>;
export type State = (name: string) => unknown;

const KINDS = new Set(
  'Comp Str Num Bool Null Arr Obj Ref Ph StateRef RuntimeRef BinOp UnaryOp Ternary Member Index Assign'.split(
    ' ',
  ),
);
const isAst = (v: object): v is ASTNode => KINDS.has((v as { k?: unknown }).k as string);

const keys = (v: object) => Object.keys(v).slice(0, 20).join(', ');

function field(v: unknown, name: string): unknown {
  if (Array.isArray(v)) {
    if (name === 'length') return v.length;
    // A note's tables, where one of them was meant.
    if (
      name === 'rows' &&
      v.length &&
      v.every((x) => Array.isArray((x as { rows?: unknown })?.rows))
    )
      throw new Wrong(
        `"rows" of ${v.length} tables: link one, with path "0" for the first (link again with the same name changes it), or read [0].rows`,
      );
    return v.map((x) => field(x, name));
  }
  if (v === null || v === undefined) throw new Wrong(`there is no "${name}": the value is empty`);
  if (typeof v !== 'object') throw new Wrong(`there is no "${name}" in ${show(v)}`);
  if (!Object.hasOwn(v, name)) throw new Wrong(`there is no "${name}" (there is: ${keys(v)})`);
  return (v as Record<string, unknown>)[name];
}

/** Equal as the language has it, less JavaScript's surprises: 5 is "5"; nothing else crosses types. */
const equal = (a: unknown, b: unknown) => {
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === typeof b) return a === b;
  return isNumeric(a) && isNumeric(b) && Number(a) === Number(b);
};

const collator = new Intl.Collator('en');

function binary(op: string, a: unknown, b: unknown): unknown {
  switch (op) {
    case '+': {
      const text = typeof a === 'string' || typeof b === 'string';
      if (!text) return numeric(a, '+') + numeric(b, '+');
      for (const v of [a, b])
        if (v !== null && typeof v === 'object')
          throw new Wrong(`+ cannot join ${show(v)} to text: use @Join`);
      if (isNumeric(a) && isNumeric(b))
        throw new Wrong(
          `${show(a)} + ${show(b)} could add or join (a number in a note's table is text): use @Sum([a, b]) or @Join([a, b], "")`,
        );
      return String(a ?? '') + String(b ?? '');
    }
    case '-':
      return numeric(a, '-') - numeric(b, '-');
    case '*':
      return numeric(a, '*') * numeric(b, '*');
    case '/':
    case '%': {
      const [x, y] = [numeric(a, op), numeric(b, op)];
      if (y === 0) throw new Wrong(`${show(a)} ${op} 0: it divides by zero`);
      return op === '/' ? x / y : x % y;
    }
    case '==':
      return equal(a, b);
    case '!=':
      return !equal(a, b);
    case '>':
      return numeric(a, op) > numeric(b, op);
    case '<':
      return numeric(a, op) < numeric(b, op);
    case '>=':
      return numeric(a, op) >= numeric(b, op);
    case '<=':
      return numeric(a, op) <= numeric(b, op);
    default:
      throw new Wrong(`there is no operator ${op}`);
  }
}

const arr = (v: unknown, fn: string): unknown[] => {
  if (!Array.isArray(v)) throw new Wrong(`@${fn} needs a list, but has ${show(v)}`);
  return v;
};
const nums = (v: unknown, fn: string, some = false) => {
  const ns = arr(v, fn).map((x) => numeric(x, `@${fn}`));
  if (some && !ns.length) throw new Wrong(`@${fn} has an empty list`);
  return ns;
};
const each = (v: unknown, fn: string, f: (n: number) => number): unknown =>
  Array.isArray(v) ? v.map((x) => each(x, fn, f)) : f(numeric(v, `@${fn}`));
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

type Fn = (...a: unknown[]) => unknown;
/** The language's functions. @Each is in {@link expression}: its template is not a value. */
export const BUILTINS: Record<string, { least: number; fn: Fn }> = {
  Count: { least: 1, fn: (v) => arr(v, 'Count').length },
  First: { least: 1, fn: (v) => arr(v, 'First')[0] ?? null },
  Last: { least: 1, fn: (v) => arr(v, 'Last').at(-1) ?? null },
  Sum: { least: 1, fn: (v) => sum(nums(v, 'Sum')) },
  Avg: {
    least: 1,
    fn: (v) => {
      const ns = nums(v, 'Avg', true);
      return sum(ns) / ns.length;
    },
  },
  Min: { least: 1, fn: (v) => nums(v, 'Min', true).reduce((a, b) => Math.min(a, b)) },
  Max: { least: 1, fn: (v) => nums(v, 'Max', true).reduce((a, b) => Math.max(a, b)) },
  Round: {
    least: 1,
    fn: (v, d) => {
      const k = 10 ** (d == null ? 0 : numeric(d, '@Round'));
      return each(v, 'Round', (n) => Math.round(n * k) / k);
    },
  },
  Abs: { least: 1, fn: (v) => each(v, 'Abs', Math.abs) },
  Floor: { least: 1, fn: (v) => each(v, 'Floor', Math.floor) },
  Ceil: { least: 1, fn: (v) => each(v, 'Ceil', Math.ceil) },
  Sort: {
    least: 1,
    fn: (v, f, direction) => {
      const by = (x: unknown) => (f ? field(x, String(f)) : x);
      if (direction != null && direction !== 'asc' && direction !== 'desc')
        throw new Wrong(`@Sort goes "asc" or "desc", not ${show(direction)}`);
      const sign = direction === 'desc' ? -1 : 1;
      return arr(v, 'Sort')
        .map((x) => [by(x), x] as const)
        .sort(([a], [b]) =>
          isNumeric(a) && isNumeric(b)
            ? sign * (Number(a) - Number(b))
            : sign * collator.compare(String(a ?? ''), String(b ?? '')),
        )
        .map(([, x]) => x);
    },
  },
  Filter: {
    least: 4,
    fn: (v, f, op, value) =>
      arr(v, 'Filter').filter((x) => {
        const a = f ? field(x, String(f)) : x;
        if (op === 'contains') return String(a ?? '').includes(String(value ?? ''));
        if (['==', '!=', '>', '<', '>=', '<='].includes(op as string))
          return binary(op as string, a, value);
        throw new Wrong(`@Filter has no operator ${show(op)}`);
      }),
  },
};

const set = (o: [string, unknown][]) => Object.fromEntries(o);

/** Values one run may work out: what bounds its memory, since a worker's cannot be. */
export const STEPS = 1_000_000;
let steps = 0;

/** A parsed program's root, worked out. */
export function evaluateRoot(v: unknown, state: State): unknown {
  steps = 0;
  return evaluate(v, state, {});
}

/** A value of the parsed program: plain, an element, or an expression. Never called on data. */
function evaluate(v: unknown, state: State, scope: Scope): unknown {
  if (++steps > STEPS) throw new Wrong('it does too much work: loop over fewer rows');
  if (v === null || typeof v !== 'object') return v ?? null;
  if (Array.isArray(v)) return v.map((x) => evaluate(x, state, scope));
  if (isElementNode(v)) return element(v.typeName, v.props, state, scope);
  if (isAst(v)) return expression(v, state, scope);
  return set(Object.entries(v).map(([k, x]) => [k, evaluate(x, state, scope)]));
}

function element(
  typeName: string,
  props: Record<string, unknown>,
  state: State,
  scope: Scope,
): Element {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (isBound(typeName, k)) {
      const n = v as { k?: string; n?: string } | null;
      if (n?.k !== 'StateRef')
        throw new Wrong(
          `${typeName} has no value of its own: it sets a $variable, declared with what it starts at, given as its ${k}, as in a line $x = 10 and ${typeName}("X", $x, 0, 50, 5)`,
        );
      out[k] = { target: n.n, value: state(n.n as string) };
    } else out[k] = evaluate(v, state, scope);
  }
  return { element: true, typeName, props: out };
}

function expression(n: ASTNode, state: State, scope: Scope): unknown {
  const ev = (x: ASTNode, s = scope) => evaluate(x, state, s);
  switch (n.k) {
    case 'Str':
    case 'Num':
    case 'Bool':
      return n.v;
    case 'Null':
      return null;
    case 'StateRef':
      return state(n.n);
    case 'Ref':
      if (!Object.hasOwn(scope, n.n)) throw new Wrong(`${n.n} is not defined here`);
      return scope[n.n];
    case 'Arr':
      return n.els.map((e) => ev(e));
    case 'Obj':
      return set(n.entries.map(([k, e]) => [k, ev(e)]));
    case 'UnaryOp':
      return n.op === '!' ? !ev(n.operand) : -numeric(ev(n.operand), '-');
    case 'Ternary':
      return ev(n.cond) ? ev(n.then) : ev(n.else);
    case 'Member':
      return field(ev(n.obj), n.field);
    case 'Index': {
      const [o, i] = [ev(n.obj), ev(n.index)];
      if (!Array.isArray(o) || typeof i === 'string') return field(o, String(i));
      if (!Number.isInteger(i) || (i as number) < 0 || (i as number) >= o.length)
        throw new Wrong(`there is no item ${show(i)}: the list has ${o.length}`);
      return o[i as number];
    }
    case 'BinOp': {
      const a = ev(n.left);
      if (n.op === '&&') return a ? ev(n.right) : a;
      if (n.op === '||') return a ? a : ev(n.right);
      return binary(n.op, a, ev(n.right));
    }
    case 'Comp': {
      if (n.name === 'Each') {
        const [list, name, template] = n.args;
        const v = name?.k === 'Str' ? name.v : name?.k === 'Ref' ? name.n : undefined;
        if (!list || !v || !template || n.args.length > 3)
          throw new Wrong('@Each takes a list, a name in quotes and what to make of each');
        return arr(ev(list), 'Each').map((x) => ev(template, { ...scope, [v]: x }));
      }
      const own = Object.hasOwn(BUILTINS, n.name) ? BUILTINS[n.name] : undefined;
      if (own) {
        if (n.args.length < own.least || n.args.length > Math.max(own.least, own.fn.length))
          throw new Wrong(`@${n.name} takes ${own.fn.length} values, not ${n.args.length}`);
        return own.fn(...n.args.map((a) => ev(a)));
      }
      if (Object.hasOwn(FNS, n.name)) return FNS[n.name]?.call(n.args.map((a) => ev(a)));
      if (n.mappedProps) return element(n.name, n.mappedProps, state, scope);
      throw new Wrong(`there is no ${n.name}`);
    }
    default:
      throw new Wrong('it sets or fetches something, which an app cannot do');
  }
}
