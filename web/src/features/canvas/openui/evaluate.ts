/** One program and its inputs, to outputs, tasks and HTML. Pure; run it in a worker (run.ts). */

import { createParser } from '@openuidev/lang-core';
import { LANG_VERSION_LINE } from '@visarium/canvas-core';
import { checkedElement, DEFS, draw, FNS, isElement, library } from './library';
import { BUILTINS, evaluateRoot } from './strict';
import { type Problem, readProgram, type Statement, tooBig } from './syntax';
import { show, Wrong } from './values';

export interface Result {
  html: string;
  outputs: Record<string, unknown>;
  summary?: string;
  tasks: { id: string; done: boolean }[];
  /** Any at all: nothing is published but the error. */
  errors: string[];
}

/** What one program may be, beside `EXPANDED`. The server holds `source` too (apps.rs). */
export const LIMITS = { source: 16 * 1024, rows: 1000, html: 60 * 1024 };

export const failed = (...errors: string[]): Result => ({
  html: '',
  outputs: {},
  tasks: [],
  errors,
});

/** The program without its version line, its line numbers kept. */
const body = (source: string) => source.replace(LANG_VERSION_LINE, (m) => m.replace(/[^\n]/g, ' '));

const schema = library.toJSONSchema();
const parser = createParser(schema, library.root);

/** Everything wrong with a program that shows without its inputs, and what it parsed to. */
function read(source: string) {
  if (new TextEncoder().encode(source).length > LIMITS.source)
    return { problems: [{ message: `the program is longer than ${LIMITS.source / 1024} KiB` }] };
  const text = body(source);
  const defs = readProgram(text);
  if (!(defs instanceof Map)) return { problems: [defs] };
  const big = tooBig(defs);
  if (big) return { problems: [big] };

  const parsed = parser.parse(text);
  const problems: Problem[] = [];
  const at = (name: string | undefined) => {
    const line = name ? defs.get(name)?.line : undefined;
    return line ? { line } : {};
  };
  if (!defs.has('root')) problems.push({ message: 'it has no root = App(…)' });
  if (parsed.queryStatements.length || parsed.mutationStatements.length)
    problems.push({ message: 'Query and Mutation are not available: read inputs as $name' });
  for (const e of parsed.meta.errors)
    if (e.severity !== 'warning') problems.push({ message: e.message, ...at(e.statementId) });
  const used = (name: string) => {
    for (const d of defs.values())
      for (const r of d.refs) if (r.name === name) return { line: r.line };
    return {};
  };
  for (const name of new Set(parsed.meta.unresolved))
    problems.push({
      message: defs.has(name) ? `${name} refers to itself` : `${name} is not defined`,
      ...used(name),
    });
  // What lang-core would skip in silence, read as fewer or other statements than these.
  if (!problems.length && parsed.meta.statementCount !== defs.size)
    problems.push({ message: 'it could not be read as written' });
  return { problems, defs, parsed };
}

const said = (p: Problem) => (p.line ? `line ${p.line}: ${p.message}` : p.message);

/** What is wrong with a program, whatever its inputs. */
export const checkProgram = (source: string): string[] => read(source).problems.map(said);

const tooManyRows = (v: unknown, depth = 0): boolean =>
  depth < 6 &&
  (Array.isArray(v)
    ? v.length > LIMITS.rows || v.some((x) => tooManyRows(x, depth + 1))
    : !!v && typeof v === 'object' && Object.values(v).some((x) => tooManyRows(x, depth + 1)));

/** "1,200" is a number to the person who typed it. */
function grouped(v: unknown): unknown {
  if (typeof v === 'string')
    return /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(v.trim()) ? Number(v.replace(/,/g, '')) : v;
  if (Array.isArray(v)) return v.map(grouped);
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, grouped(x)]));
  return v;
}

/** A published value: plain data, every number finite. */
function plain(v: unknown, where: string): void {
  if (typeof v === 'number' && !Number.isFinite(v)) throw new Wrong(`${where} is not a number`);
  if (isElement(v)) throw new Wrong(`${where} is a ${v.typeName}: outputs are values`);
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) plain(x, `${where}.${k}`);
}

export function evaluateProgram(source: string, inputs: Record<string, unknown>): Result {
  const { problems, defs, parsed } = read(source);
  if (problems.length || !defs || !parsed) return failed(...new Set(problems.map(said)));
  if (tooManyRows(inputs)) return failed(`an input has more than ${LIMITS.rows} rows`);

  const declared = (parsed.stateDeclarations ?? {}) as Record<string, unknown>;
  const given = new Map(Object.entries(inputs).map(([k, v]) => [`$${k}`, grouped(v)]));
  const state = (n: string) => given.get(n) ?? declared[n] ?? null;
  const missing = new Set(
    [...variables(defs)].filter((n) => state(n) === null).map((n) => n.slice(1)),
  );
  if (missing.size)
    return failed(
      ...[...missing].map((n) =>
        n in inputs
          ? `"${n}" is empty: the field its link reads is not there`
          : `nothing is linked or set as "${n}"${Object.keys(inputs).length ? ` (there is: ${Object.keys(inputs).join(', ')})` : ''}`,
      ),
    );

  try {
    const value = evaluateRoot(parsed.root ?? parsed.rootExpression, state);
    if (!isElement(value) || value.typeName !== 'App') throw new Wrong('root must be an App');
    const app = checkedElement(value);
    const p = app.props as {
      outputs: Record<string, unknown>;
      summary?: string;
      tasks?: unknown[];
    };
    plain(p.outputs, 'outputs');
    const html = draw(app);
    if (html.length > LIMITS.html) throw new Wrong('what it draws is too large');
    const tasks = (p.tasks ?? []).flat().map((t) => {
      if (!isElement(t) || t.typeName !== 'Task')
        throw new Wrong(`App's tasks are Task(…), not ${isElement(t) ? t.typeName : show(t)}`);
      return t.props as { id: string; done: boolean };
    });
    return {
      html: `<div>${html}</div>`,
      outputs: JSON.parse(JSON.stringify(p.outputs)),
      ...(p.summary ? { summary: p.summary } : {}),
      tasks,
      errors: [],
    };
  } catch (e) {
    if (e instanceof Wrong) return failed(e.message);
    throw e;
  }
}

/** Every $variable a program declares or reads. */
function* variables(defs: Map<string, Statement>) {
  for (const d of defs.values()) {
    if (d.name.startsWith('$')) yield d.name;
    for (const r of d.refs) if (r.name.startsWith('$')) yield r.name;
  }
}

/** The names a program can use: what the reference must teach. */
export const NAMES = {
  components: Object.keys(DEFS),
  functions: ['Each', ...Object.keys(BUILTINS), ...Object.keys(FNS)],
};
