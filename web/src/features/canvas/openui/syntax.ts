/**
 * A strict reading of a program's text. lang-core's parser is made for
 * programs still being streamed: it closes what is open and skips what it
 * cannot read, so a broken program would run as a different one. Nothing it
 * would repair gets past here. Also measures a program with its references
 * written out, before anything is expanded.
 */

export interface Problem {
  message: string;
  /** In the app's source, counted from 1. */
  line?: number;
}

export interface Statement {
  name: string;
  line: number;
  size: number;
  each: number;
  depth: number;
  refs: { name: string; each: number; depth: number; line: number }[];
  /** A default: no names, calls or operators in it. */
  literal: boolean;
}

interface Token {
  /** What it is: `str`, `num`, `name`, `$`, `@`, `nl`, `end`, or the punctuation itself. */
  t: string;
  v: string;
  line: number;
}

const MAX_DEPTH = 48;
const TOKEN =
  /([ \t\r]+|#[^\n]*|\/\/[^\n]*)|(\n)|("(?:[^"\\\n]|\\[^\n])*"|'(?:[^'\\\n]|\\[^\n])*')|(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(\$[A-Za-z_]\w*)|(@[A-Za-z_]\w*)|([A-Za-z_]\w*)|(==|!=|>=|<=|&&|\|\||[()[\]{},:.?=!<>+\-*/%])/y;
const KINDS = ['', '', 'nl', 'str', 'num', '$', '@', 'name', 'op'];
/** lang-core's call form: a name that starts with a capital. */
const CALL = /^[A-Z]/;

class Bad extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(message);
  }
}

function tokens(text: string): Token[] {
  const out: Token[] = [];
  let line = 1;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(text);
    if (!m) {
      const c = text[at];
      throw new Bad(
        c === '"' || c === "'" ? 'a text is not closed on its line' : `unexpected ${c}`,
        line,
      );
    }
    if (m[1] !== undefined) continue;
    const kind = KINDS[m.findIndex((g, i) => i > 0 && g !== undefined)] as string;
    out.push({ t: kind === 'op' ? m[0] : kind, v: m[0], line });
    if (kind === 'nl') line++;
  }
  out.push({ t: 'end', v: 'the end', line });
  return out;
}

/** Newlines that end nothing, dropped: inside brackets, and around a ternary (as lang-core splits). */
function joined(all: Token[]): Token[] {
  const out: Token[] = [];
  let depth = 0;
  let ternary = 0;
  all.forEach((k, i) => {
    if (k.t === 'nl') {
      let next = i;
      while (all[next]?.t === 'nl') next++;
      if (depth > 0 || ternary > 0 || all[next]?.t === '?') return;
    } else if ('([{'.includes(k.t)) depth++;
    else if (')]}'.includes(k.t)) depth--;
    else if (k.t === '?' && depth === 0) ternary++;
    else if (k.t === ':' && depth === 0 && ternary > 0) ternary--;
    out.push(k);
  });
  return out;
}

const INFIX = new Set(['||', '&&', '==', '!=', '<', '>', '<=', '>=', '+', '-', '*', '/', '%']);

/** Every statement of a program, or the first thing wrong with it. `text` has its version line blanked. */
export function readProgram(text: string): Map<string, Statement> | Problem {
  const out = new Map<string, Statement>();
  try {
    const all = joined(tokens(text));
    let pos = 0;
    const cur = () => all[pos] as Token;
    const unexpected = (wanted: string): never => {
      const k = cur();
      const got = k.t === 'nl' ? 'the line ends' : k.t === 'end' ? 'it ends' : `there is ${k.v}`;
      throw new Bad(`expected ${wanted}, but ${got}`, k.line);
    };
    const eat = (t: string, wanted = t) => {
      if (cur().t !== t) unexpected(wanted);
      return all[pos++] as Token;
    };
    let s: Statement;
    let each = 0;
    let depth = 0;
    const inside = (close: string, item: () => void) => {
      if (++depth > MAX_DEPTH)
        throw new Bad(`it is nested more than ${MAX_DEPTH} deep`, cur().line);
      s.depth = Math.max(s.depth, depth);
      while (cur().t !== close) {
        item();
        if (cur().t !== close) eat(',', `, or ${close}`);
      }
      pos++;
      depth--;
    };
    const ref = (k: Token) => s.refs.push({ name: k.v, each, depth, line: k.line });
    const call = (k: Token) => {
      pos++;
      s.literal = false;
      const loops = k.v === '@Each';
      if (loops) s.each = Math.max(s.each, ++each);
      inside(')', expr);
      if (loops) each--;
    };
    const primary = () => {
      const k = cur();
      s.size++;
      if (k.t === 'str' || k.t === 'num') pos++;
      else if (k.t === '$') {
        pos++;
        s.literal = false;
        ref(k);
      } else if (k.t === '@') {
        pos++;
        if (cur().t !== '(') unexpected(`( after ${k.v}`);
        call(k);
      } else if (k.t === 'name') {
        pos++;
        if (k.v === 'true' || k.v === 'false' || k.v === 'null') return;
        s.literal = false;
        if (cur().t === '(') {
          if (!CALL.test(k.v))
            throw new Bad(`${k.v}(…) is not a component; functions start with @`, k.line);
          call(k);
        } else ref(k);
      } else if (k.t === '(') {
        pos++;
        if (++depth > MAX_DEPTH) throw new Bad(`it is nested more than ${MAX_DEPTH} deep`, k.line);
        expr();
        depth--;
        eat(')');
      } else if (k.t === '[') {
        pos++;
        inside(']', expr);
      } else if (k.t === '{') {
        pos++;
        inside('}', () => {
          if (cur().t !== 'name' && cur().t !== 'str' && cur().t !== 'num') unexpected('a key');
          pos++;
          eat(':');
          expr();
        });
      } else unexpected('a value');
    };
    const unary = () => {
      let signs = 0;
      while (cur().t === '-' || cur().t === '!') {
        if (cur().t === '!') s.literal = false;
        if (++signs > MAX_DEPTH) throw new Bad('too many signs', cur().line);
        s.size++;
        pos++;
      }
      primary();
      for (;;) {
        if (cur().t === '.') {
          pos++;
          if (cur().t !== 'name' && cur().t !== 'num' && cur().t !== 'str') unexpected('a field');
          pos++;
        } else if (cur().t === '[') {
          pos++;
          expr();
          eat(']');
        } else return;
        s.size++;
        s.literal = false;
      }
    };
    /** Nested ternaries and long chains are calls here, so they count as depth too. */
    let chain = 0;
    const expr = () => {
      if (++chain > 400) throw new Bad('it is nested too deeply', cur().line);
      unary();
      let n = 0;
      while (INFIX.has(cur().t)) {
        // lang-core nests a chain to the left, one level an operator.
        if (++n > 400) throw new Bad('it has too many operators in a row', cur().line);
        pos++;
        s.size++;
        s.literal = false;
        unary();
      }
      if (cur().t === '?') {
        pos++;
        s.size++;
        s.literal = false;
        expr();
        eat(':');
        expr();
      }
      chain--;
    };

    while (cur().t !== 'end') {
      if (cur().t === 'nl') {
        pos++;
        continue;
      }
      const k = cur();
      if (k.t !== 'name' && k.t !== '$') unexpected('name = value');
      pos++;
      eat('=', `= after ${k.v}`);
      if (out.has(k.v)) throw new Bad(`${k.v} is defined twice`, k.line);
      s = { name: k.v, line: k.line, size: 0, each: 0, depth: 0, refs: [], literal: true };
      expr();
      if (cur().t !== 'nl' && cur().t !== 'end') unexpected('the end of the line');
      if (k.t === '$' && !s.literal)
        throw new Bad(
          `${k.v} must be a plain value: what it is until a link or literal sets it`,
          k.line,
        );
      out.set(k.v, s);
    }
    return out;
  } catch (e) {
    if (e instanceof Bad) return { message: e.message, line: e.line };
    throw e;
  }
}

/** What one program may be, its references written out. */
export const EXPANDED = { size: 20_000, depth: MAX_DEPTH, each: 2 };

/** Refuses a program that would blow up, before anything is expanded. */
export function tooBig(defs: Map<string, Statement>): Problem | null {
  type Total = { size: number; each: number; depth: number };
  const done = new Map<string, Total>();
  const walk = (name: string, seen: Set<string>): Total => {
    const known = done.get(name);
    if (known) return known;
    const d = defs.get(name);
    if (!d || seen.has(name)) return { size: 1, each: 0, depth: 0 };
    seen.add(name);
    const t: Total = { size: d.size, each: d.each, depth: d.depth };
    for (const r of d.refs) {
      const sub = walk(r.name, seen);
      t.size = Math.min(1e9, t.size + sub.size);
      t.each = Math.max(t.each, r.each + sub.each);
      t.depth = Math.max(t.depth, r.depth + sub.depth);
    }
    seen.delete(name);
    done.set(name, t);
    return t;
  };
  for (const [name, { line }] of defs) {
    const t = walk(name, new Set());
    if (t.size > EXPANDED.size)
      return { message: `the program is too large once '${name}' is written out in full`, line };
    if (t.each > EXPANDED.each)
      return { message: `@Each is nested more than ${EXPANDED.each} deep in '${name}'`, line };
    if (t.depth > EXPANDED.depth)
      return { message: `'${name}' is nested more than ${EXPANDED.depth} deep`, line };
  }
  return null;
}
