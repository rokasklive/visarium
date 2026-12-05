import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { z } from 'zod/v4';
import { evaluateProgram, LIMITS, NAMES } from './evaluate';
import { DEFS, library } from './library';
import { STEPS } from './strict';
import { EXPANDED } from './syntax';

/**
 * The agents' reference of the language (`app_guide`), made from what the board
 * has. Stale, this fails: run `pnpm --filter @visarium/web exec vitest run -u reference`.
 */

const kib = (n: number) => `${n / 1024} KiB`;
const type = (s: z.core.JSONSchema._JSONSchema): string => {
  if (typeof s === 'boolean') return 'any';
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(' or ');
  if (s.type === 'array')
    return (s.items as z.core.JSONSchema.JSONSchema)?.anyOf ? 'values' : 'list';
  if (s.anyOf) return 'value';
  return (
    (
      {
        string: 'text',
        number: 'number',
        integer: 'whole number',
        boolean: 'true or false',
        object: 'object',
      } as Record<string, string>
    )[s.type as string] ?? 'any'
  );
};
const args = (schema: z.ZodObject, sets?: string) => {
  const j = z.toJSONSchema(schema, { io: 'input' });
  return Object.entries(j.properties ?? {})
    .map(
      ([n, s]) =>
        `${n}${j.required?.includes(n) ? '' : '?'}: ${n === sets ? '$variable' : type(s)}`,
    )
    .join(', ');
};

/** The language's own functions: what `BUILTINS` cannot say of itself. */
const OWN: Record<string, string> = {
  Each: '@Each(list, "r", template) makes one template per item; "r" names the item inside it only: @Each($t.rows, "r", r.Watts * r.Hours)',
  Count: '@Count(list)',
  First: '@First(list), null if it is empty',
  Last: '@Last(list), null if it is empty',
  Sum: '@Sum(numbers), 0 if it is empty',
  Avg: '@Avg(numbers), an error if it is empty',
  Min: '@Min(numbers), an error if it is empty',
  Max: '@Max(numbers), an error if it is empty',
  Round: '@Round(number or list, decimals?)',
  Abs: '@Abs(number or list)',
  Floor: '@Floor(number or list)',
  Ceil: '@Ceil(number or list)',
  Sort: '@Sort(list, "field", "asc" or "desc"): numbers as numbers, anything else as text; "" sorts plain values',
  Filter:
    '@Filter(list, "field", operator, value): == != > < >= <= or "contains", the operator in quotes; "" tests plain values',
};

const EXAMPLES: [string, string][] = [
  ['Totals of a table, a share by category, and an object built from rows', 'cabin-load'],
  ['A chart of every column of a table, whatever they are', 'sales'],
  ['A slider', 'cabin-battery'],
  ['Checks over other apps, which set the tasks of a checklist', 'cabin-verdict'],
  ['A rack', 'rack'],
];
const fixture = (n: string) =>
  readFileSync(`${import.meta.dirname}/../../../../e2e/fixtures/apps/${n}.oui`, 'utf8').trim();

function reference(): string {
  const fns = library.functions ?? {};
  const parts = [
    `# App programs

Make an app with app_create(title, source), not item_create; connect its inputs
with link; run it with app_run, which says what is wrong. Change it with
item_edit.

A program is an app's source. Its first line is exactly \`openui 1\`. Then one
statement a line, \`name = expression\`, in any order; a list, object or call may
go over several lines inside its brackets. \`#\` starts a comment. \`root\` is
always \`App(…)\`:

\`\`\`
openui 1
$appliances = null
$hours = 24
root = App([Figure("Energy a day", @Round(wh), "Wh"), Slider("Hours", $hours, 0, 24, 1)], {wh: wh}, @Fixed(wh) + " Wh a day")
wh = @Sum(@Each($appliances.rows, "r", r.Watts * $hours))
\`\`\`

## Inputs

\`$name\` is an input. \`$name = null\` must be linked or set as a literal, or the
app waits for it; \`$name = 24\` has a default. Connect one with
link(type: "feeds", view, path, name: "name"). What each view gives:

- note \`frontmatter\`: an object; path "battery_kwh" gives one field.
- note \`tables\`: always with a path, "0" for the first table, which is
  \`{headers, rows}\`: read \`$t.rows\`, a list of objects by column header.
  link(from: "n1", to: "a1", type: "feeds", view: "tables", path: "0", name: "t")
- app \`outputs\`: its outputs object; path "loadWh" gives one.
- checklist \`tasks\`: \`{title, tasks}\`.

Cells are text; text that is a number (\`"60"\`, \`"1,200"\`) works as one in
arithmetic, comparisons, functions and charts.

## Outputs and tasks

App's second argument is what other apps read: publish exact numbers, and round
only what is shown (Figure, Text, the summary), unless asked otherwise; a list
is published as a list (\`late.Customer\`), not as @Join text. To set a
checklist's tasks, give App a fourth argument, a list of Task(id, done), and
link the app to that checklist with type "updates":
\`App([…], {ok: ok}, "All good", [Task("t1", ok), Task("t2", n < 10)])\`.
done false makes the task blocked.

## Values

Text in double quotes, numbers, \`true\`, \`false\`, \`null\`, lists \`[a, b]\`,
objects \`{name: value}\`. \`a.b\` reads a field; \`r["Sun hours"]\` one whose name
is not a plain word; \`list[0]\` an item. A field of a list is that field of each
item: \`$t.rows.Watts\` is a list, \`list.length\` its length. Operators:
\`+ - * / %\`, \`== != < > <= >=\`, \`&& || !\`, \`condition ? a : b\`. \`+\` adds two
numbers, or joins when either is text; two texts that are numbers are an error, as in \`r.At + r.Units\` of a table:
\`@Sum([a, b])\` adds them, \`@Join([a, b], "")\` joins. Operators work on one
value at a time: for a list, use @Each.

Nothing is read as 0 or left out: a field that is not there, text in
arithmetic, a division by zero, a list where a number goes or a wrong argument
ends the run in an error that names it, and nothing is published. There is no
HTML, style, colour, network, date, random number or state to keep; every
number shown should be worked out from inputs.

## Components

Arguments go by position, \`?\` may be left out (null skips one). \`value\` is text,
a number, true, false or null; \`values\` is a list of them. Lists of components
may be nested, so \`[Col(…), @Each(…, Col(…))]\` works.
`,
    ...Object.entries(DEFS).map(([n, d]) => `- ${n}(${args(d.props, d.sets)}): ${d.about}.`),
    '\n## Functions\n',
    ...NAMES.functions.map((n) => {
      if (OWN[n]) return `- ${OWN[n]}.`;
      const f = fns[n];
      if (!f) throw new Error(`@${n} is not described`);
      return `- @${n}(${args(f.params as unknown as z.ZodObject)}): ${f.description}.`;
    }),
    `
## Limits

The source is at most ${kib(LIMITS.source)}, an input at most ${LIMITS.rows.toLocaleString('en-US')} rows, and what it
draws at most ${kib(LIMITS.html)}. A run ends after a second, or ${STEPS.toLocaleString('en-US')} values worked out.
With every name written out in full, a program is at most ${EXPANDED.size.toLocaleString('en-US')} parts, ${EXPANDED.depth}
deep, with @Each at most ${EXPANDED.each} inside one another.

## Examples
`,
    ...EXAMPLES.map(([about, n]) => `${about}:\n\n\`\`\`\n${fixture(n)}\n\`\`\`\n`),
  ];
  return parts.join('\n');
}

test('the agents’ reference is the language the board has', async () => {
  await expect(reference()).toMatchFileSnapshot('../../../../../server/src/agent/app_language.md');
});

test('its first example runs', () => {
  const source = /```\n(openui 1[\s\S]*?)\n```/.exec(reference())?.[1] ?? '';
  const r = evaluateProgram(source, { appliances: { rows: [{ Watts: '60' }] } });
  expect(r.errors).toEqual([]);
  expect(r.outputs).toEqual({ wh: 1440 });
});
