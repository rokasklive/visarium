import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { checkProgram, evaluateProgram } from './evaluate';

const read = (f: string) =>
  readFileSync(`${import.meta.dirname}/../../../../e2e/fixtures/apps/${f}`, 'utf8');
/** The HTML fixture's own compute(), as the oracle. */
const oracle = (
  name: string,
): ((a: unknown) => {
  outputs: Record<string, unknown>;
  text?: string;
  changes?: { taskId: string; state: string }[];
}) => {
  const scripts = [...read(`${name}.html`).matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (m) => m[1],
  );
  const head = (scripts[0] ?? '').split(/^function draw/m)[0];
  const helpers = [...(scripts[1] ?? '').matchAll(/^const (num|esc|fmt) = .*$/gm)]
    .map((m) => m[0])
    .join('\n');
  return new Function(`${helpers}\n${head}\nreturn compute`)();
};
const site = { panels: 4, panel_watts: 400, roof_width_m: 5.2, roof_depth_m: 4, battery_kwh: 10 };
const appliances = {
  headers: [],
  rows: [
    { Appliance: 'Fridge', Category: 'Kitchen', Watts: '60', Hours: '24' },
    { Appliance: 'Kettle', Category: 'Kitchen', Watts: '1500', Hours: '0.2' },
    { Appliance: 'Pump', Category: 'Water', Watts: '1,200', Hours: '0.5' },
    { Appliance: 'Laptop', Category: 'Work', Watts: '65', Hours: '8' },
  ],
};
const sun = {
  rows: [
    ['Jan', 1.1],
    ['Apr', 3.6],
    ['Jul', 5.2],
    ['Dec', 0.9],
  ].map(([Month, h]) => ({ Month, 'Sun hours': String(h) })),
};
const both = (name: string, inputs: Record<string, unknown>, drop: string[] = []) => {
  const want = oracle(name)(inputs);
  const got = evaluateProgram(read(`${name}.oui`), inputs);
  expect(got.errors).toEqual([]);
  const w = { ...want.outputs };
  const g = { ...got.outputs };
  for (const k of drop) {
    delete w[k];
    delete g[k];
  }
  expect(g).toEqual(w);
  expect(got.summary).toBe(want.text);
  if (want.changes)
    expect(got.tasks.map((t) => [t.id, t.done ? 'done' : 'blocked'])).toEqual(
      want.changes.map((c) => [c.taskId, c.state]),
    );
  return got;
};

describe('the ports agree with the HTML apps', () => {
  test('load, plain numbers', () => {
    both('cabin-load', {
      appliances: { rows: appliances.rows.filter((r) => r.Appliance !== 'Pump') },
    });
  });
  test('load, "1,200" in a cell', () => {
    both('cabin-load', { appliances });
  });
  test.each([0.2, 0.35])('battery, reserve %s', (reserve) => {
    both('cabin-battery', { battery_kwh: 10, load_wh: 4460, reserve });
  });
  test.each([2, 40])('roof, %s panels', (panels) => {
    both('cabin-roof', { site: { ...site, panels } });
  });
  test.each([1000, 4460])('solar, load %s', (loadWh) => {
    both('cabin-solar', { site, sun, load: { loadWh } });
  });
  test.each([1800, 2500])('verdict, %s W', (watts) => {
    both('cabin-verdict', {
      solar: { worstRatio: 0.6, worstMonth: 'Dec' },
      battery: { days: 2.1 },
      load: { largest: { name: 'Kettle', watts } },
      roof: { fits: true, wanted: 4, max: 8 },
    });
  });
  test('sales', () => {
    const rows = [
      ['Q1', '10', '20'],
      ['Q2', '30', '5'],
    ].map(([Quarter, North, South]) => ({ Quarter, North, South }));
    const r = evaluateProgram(read('sales.oui'), { sales: { rows } });
    expect(r.errors).toEqual([]);
    expect(r.outputs).toEqual({ totals: { North: 40, South: 25 } });
    expect(r.html.match(/<rect class="mark/g)).toHaveLength(4);
  });
});

test('the rack draws the HTML rack: its devices, at their units', () => {
  const rack = JSON.parse(/id="rack">([\s\S]*?)<\/script>/.exec(read('rack.html'))?.[1] ?? '');
  const r = evaluateProgram(read('rack.oui'), {});
  expect(r.errors).toEqual([]);
  expect(r.html).toContain(
    `aria-label="Plan, 1 by ${rack.units}, of ${rack.devices.map((d: { name: string }) => d.name).join(', ')}"`,
  );
  const boxes = [...r.html.matchAll(/y="([\d.]+)" width="[\d.]+" height="([\d.]+)" rx="3"/g)];
  expect(boxes.map((b) => [(Number(b[1]) - 1) / 18, (Number(b[2]) + 2) / 18])).toEqual(
    rack.devices.map((d: { at: number; size: number }) => [
      rack.units - (d.at + d.size - 1),
      d.size,
    ]),
  );
  expect(r.outputs).toEqual({ used: 11, free: 1 });
});

const P = (s: string) => `openui 1\n${s}`;
describe('a wrong program publishes nothing', () => {
  const t = { t: { rows: [{ a: 1 }] } };
  test.each([
    ['missing input', P('$x = null\nroot = App([], {v: $x})'), {}, /nothing is linked/],
    ['undeclared input', P('root = App([], {v: $x})'), {}, /nothing is linked/],
    [
      'field typo',
      P('$t = null\nroot = App([], {v: @Sum($t.rows.b)})'),
      t,
      /no "b" \(there is: a\)/,
    ],
    [
      'field typo in @Each',
      P('$t = null\nroot = App([], {v: @Sum(w)})\nw = @Each($t.rows, "r", r.b * 2)'),
      t,
      /no "b"/,
    ],
    [
      'typo on a computed value',
      P('$t = null\nroot = App([], {v: w.zz})\nw = @Each($t.rows, "r", {y: r.a})'),
      t,
      /no "zz"/,
    ],
    [
      'sort field typo',
      P('$t = null\nroot = App([], {v: @First(@Sort($t.rows, "b"))})'),
      t,
      /no "b"/,
    ],
    ['unknown component', P('root = App([Gauge(1)], {})'), {}, /Gauge/],
    ['unknown function', P('root = App([], {v: @Nope(1)})'), {}, /Nope/],
    ['undefined name', P('root = App([nope], {})'), {}, /nope/],
    ['query', P('q = Query("x", {}, {})\nroot = App([], {v: q})'), {}, /./],
    [
      'not a number',
      P('$t = null\nroot = App([], {v: @Sum($t.rows.a) })'),
      { t: { rows: [{ a: 'n/a' }] } },
      /not a number/,
    ],
  ])('%s', (_n, src, inputs, why) => {
    const r = evaluateProgram(src, inputs);
    expect(r.errors.join('; ')).toMatch(why);
    expect(r.outputs).toEqual({});
  });
});

describe('limits', () => {
  const big = (s: string) => checkProgram(P(s)).join();
  test('doubling', () => {
    let s = 'root = App(a24, {})\na0 = [1, 1]\n';
    for (let i = 1; i <= 24; i++) s += `a${i} = [a${i - 1}, a${i - 1}]\n`;
    expect(big(s)).toMatch(/too large/);
  });
  test('nesting', () => {
    for (const n of [100, 7000])
      expect(big(`root = App(${'['.repeat(n)}${']'.repeat(n)}, {})`)).toMatch(/nested/);
    expect(big(`root = App([], {v: ${'-'.repeat(100)}1})`)).toMatch(/signs/);
    expect(big(`root = App([], {v: ${'1+'.repeat(600)}1})`)).toMatch(/operators/);
    expect(big(`root = App([], {v: ${'true ? '.repeat(600)}1${' : 1'.repeat(600)}})`)).toMatch(
      /nested/,
    );
  });
  test('longer than 16 KiB, in bytes', () => {
    expect(big(`root = App(["${'ž'.repeat(9000)}"], {})`)).toMatch(/16 KiB/);
  });
  test('@Each in @Each in @Each, through a name', () => {
    expect(
      big('root = App(a, {})\na = @Each($x, "i", @Each($x, "j", b))\nb = @Each($x, "k", 1)'),
    ).toMatch(/Each/);
  });
  test('rows', () => {
    expect(evaluateProgram(P('root = App([], {})'), { x: Array(1001).fill(1) }).errors[0]).toMatch(
      /rows/,
    );
  });
  test('work', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ i }));
    const r = evaluateProgram(
      P('$x = null\nroot = App([], {v: a})\na = @Each($x, "i", @Each($x, "j", {a: i.i, b: j.i}))'),
      { x: rows },
    );
    expect(r.errors.join()).toMatch(/too much work/);
  });
  test('markup is text', () => {
    const r = evaluateProgram(
      P('root = App([Text("<img src=x onerror=alert(1)>"), Badge("a", "good\\" onx=\\"1")], {})'),
      {},
    );
    expect(r.html).not.toMatch(/<img|onx="/);
  });
});

describe('nothing is repaired in silence', () => {
  test.each([
    ['an open bracket', 'root = App([], {v: @Sum([1,2)})', /line 2: expected , or \]/],
    ['an open text', 'root = App([], {v: "abc)', /line 2: a text is not closed/],
    ['a program cut short', 'root = App([], {v: a})\na = {b: 1', /line 3: .*it ends/],
    ['a stray line', 'root = App([], {a: 1})\nfoo bar baz', /line 3: expected = after foo/],
    ['stray text after a value', 'root = App([], {a: 1}) junk', /expected the end of the line/],
    ['stray characters', 'root = App([], {v: 1 $ 2})', /unexpected \$/],
    ['a missing comma', 'root = App([], {v: [1 2]})', /expected , or \]/],
    ['a code fence', '```\nroot = App([], {})\n```', /unexpected `/],
    ['a name twice', 'root = App([], {})\nroot = App([], {a: 1})', /line 3: root is defined twice/],
    ['a name of itself', 'root = App([], {v: a})\na = b\nb = a', /refers to itself/],
    ['no root', 'x = 1', /no root/],
    ['root that is no App', 'root = Text("a")', /root must be an App/],
    ['a component in lower case', 'root = text("a")', /functions start with @/],
    ['a setter', '$x = 1\nroot = App([], {v: @Set($x, 2)})', /there is no Set/],
    ['an assignment', '$x = 1\nroot = App([], {v: $x = 2})', /expected , or }/],
    ['a default that computes', '$x = @Sum([1])\nroot = App([], {v: $x})', /plain value/],
    ['a line that ends early', 'root = App([], {v: a})\na = 1 +\n2', /line 3: expected a value/],
    ['unused and wrong', 'root = App([], {})\nx = Text(1,2,3,4)', null],
  ])('%s', (_n, s, why) => {
    const errors = evaluateProgram(P(s), {}).errors.join('; ');
    if (why) expect(errors).toMatch(why);
    else expect(errors).toBe('');
  });
  test('what the parser reads, it still reads', () => {
    const r = evaluateProgram(
      P(`# a comment, "with quotes
// another
$x = -2 # a default
root = App([Text('single \\'quoted\\'')], {
  a: 1 +
    2,  "b c": -$x, d: $x < 0
    ? "neg" : "pos", e: {1: [1, 2,],}.1[1], f: !false && (1 - -1) == 2,
})
t = $x > 0
  ? 1
  : 2`),
      {},
    );
    expect(r.errors).toEqual([]);
    expect(r.outputs).toEqual({ a: 3, 'b c': 2, d: 'neg', e: 2, f: true });
  });
});

describe('every operator and function refuses what it cannot compute', () => {
  const rows = [
    { n: '60', m: '24', t: 'x', e: '', o: { a: 1 } },
    { n: '1,200', m: '2', t: 'y', e: '', o: { a: 2 } },
  ];
  const run = (v: string) =>
    evaluateProgram(P(`$t = null\nroot = App([], {v: ${v}})`), { t: { rows } });
  const ops = ['-', '*', '/', '%', '<', '>', '<=', '>='];
  test.each(
    ops.flatMap(
      (o) =>
        [
          [`$t.rows[0].t ${o} 2`, /"x" is not a number/],
          [`$t.rows[0].e ${o} 2`, /empty value/],
          [`null ${o} 2`, /empty value/],
          [`$t.rows.n ${o} $t.rows.m`, /@Each/],
          [`{a: 1} ${o} 2`, /not a number/],
          [`true ${o} 2`, /not a number/],
        ] as const,
    ),
  )('%s', (v, why) => expect(run(v).errors.join()).toMatch(why));
  test.each([
    ['$t.rows[0].n + $t.rows[0].m', /could add or join/],
    ['1 + $t.rows[0].m', /could add or join/],
    ['1 + null', /empty value/],
    ['$t.rows + "x"', /@Join/],
    ['$t.rows.n + 1', /@Each/],
    ['1 / 0', /divides by zero/],
    ['1 % 0', /divides by zero/],
    ['-$t.rows[0].t', /not a number/],
    ['$t.rows[5]', /the list has 2/],
    ['$t.rows[0 - 1]', /the list has 2/],
    ['$t.rows[0][$t.rows[0].t]', /no "x"/],
    ['$t.constructor', /no "constructor"/],
    ['"a".constructor', /no "constructor"/],
    ['$t.rows["constructor"]', /no "constructor"/],
    ['@First([]).a', /empty/],
    ['@Count(1)', /needs a list/],
    ['@First(1)', /needs a list/],
    ['@Last("x")', /needs a list/],
    ['@Sum(5)', /needs a list/],
    ['@Sum($t.rows.t)', /not a number/],
    ['@Sum([[1]])', /has a list/],
    ['@Avg([])', /empty list/],
    ['@Min([])', /empty list/],
    ['@Max([])', /empty list/],
    ['@Round($t.rows.t)', /not a number/],
    ['@Abs("x")', /not a number/],
    ['@Floor(null)', /empty value/],
    ['@Ceil([""])', /empty value/],
    ['@Sort($t.rows, "zz")', /no "zz"/],
    ['@Sort($t.rows, "n", "down")', /asc/],
    ['@Filter($t.rows, "zz", "==", 1)', /no "zz"/],
    ['@Filter($t.rows, "t", ">", 1)', /not a number/],
    ['@Filter($t.rows, "t", "~", 1)', /no operator/],
    ['@Filter($t.rows, "t", "==")', /takes 4|missing|required/],
    ['@Sum()', /takes 1|missing|required/],
    ['@Each(5, "r", r)', /needs a list/],
    ['@GroupSum($t.rows, "t", ["1"])', /2 rows, but 1/],
    ['@GroupSum($t.rows, "t", $t.rows.t)', /not a number/],
    ['@Columns($t.rows, "zz")', /no "zz"/],
    ['@Record([{k: "a", v: 1}, {k: "a", v: 2}], "k", "v")', /"a" twice/],
    ['@Record([{k: "__proto__", v: 1}], "k", "v")', /__proto__/],
    ['@Record($t.rows, "zz", "n")', /no "zz"/],
    ['@Fixed($t.rows[0].t)', /not a number/],
    ['Text("x")', /outputs are values/],
    ['1e308 * 10', /is not a number/],
  ])('%s', (v, why) => expect(run(v).errors.join()).toMatch(why));
  test.each([
    ['@Sum([$t.rows[0].n, $t.rows[0].m])', 84],
    ['$t.rows[1].n * 2', 2400],
    ['@Join([$t.rows[0].n, $t.rows[0].m], "")', '6024'],
    ['"a" + 1 + null', 'a1'],
    ['$t.rows["n"]', ['60', 1200]],
    ['$t.rows.o.a', [1, 2]],
    ['5 == "5"', true],
    ['"" == 0', false],
    ['null == ""', false],
    ['true == 1', false],
    ['1 == 2 ? 1 / 0 : 3', 3],
    ['false && 1 / 0', false],
    ['@Sum([])', 0],
    ['@Round([1.26, "2.34"], 1)', [1.3, 2.3]],
    ['@Sort(["b", "ä", "a"])', ['a', 'ä', 'b']],
    ['@Filter($t.rows, "n", ">", 100).t', ['y']],
    ['@Each($t.rows, "r", @Each([1], "s", r.t + s))', [['x1'], ['y1']]],
    ['@Columns([{a: 1, b: 2}], "a")', [{ name: 'b', values: [2] }]],
  ])('%s is a value', (v, want) => {
    const r = run(v);
    expect(r.errors).toEqual([]);
    expect(r.outputs).toEqual({ v: want });
  });
  test('data shaped like a program is data', () => {
    const t = {
      k: 'StateRef',
      n: '$secret',
      type: 'element',
      typeName: 'Notice',
      props: {},
      partial: false,
      steps: [],
    };
    const r = evaluateProgram(
      P('$t = null\n$secret = 1\nroot = App([], {v: $t, w: @Each([$t], "x", x)})'),
      { t },
    );
    expect(r.outputs).toEqual({ v: t, w: [t] });
    expect(evaluateProgram(P('$t = null\nroot = App([$t], {})'), { t }).errors.join()).toMatch(
      /cannot be drawn/,
    );
  });
  test('the same in any locale', () => {
    const was = Number.prototype.toLocaleString;
    const compare = String.prototype.localeCompare;
    const lt = new Intl.Collator('lt').compare;
    // What a Lithuanian client would give code that does not say which locale.
    Number.prototype.toLocaleString = function (l, o) {
      return was.call(this, l ?? 'lt-LT', o);
    };
    String.prototype.localeCompare = function (o) {
      return lt(String(this), o);
    };
    try {
      const r = run('[@Fixed(1234.5, 1), @Join(@Sort(["y", "i", "k"]))]');
      expect(r.outputs).toEqual({ v: ['1,234.5', 'i, k, y'] });
    } finally {
      Number.prototype.toLocaleString = was;
      String.prototype.localeCompare = compare;
    }
  });
});

describe('components', () => {
  const draw = (body: string, inputs = {}) =>
    evaluateProgram(P(`root = App([${body}], {})`), inputs);
  test('a seventh series is summed into Other', () => {
    const r = draw(
      `BarChart(["a"], [${'1234567'.split('').map((n) => `Series("s${n}", [${n}])`)}])`,
    );
    expect(r.errors).toEqual([]);
    expect(r.html).toContain('Other: 13');
    expect(r.html).toContain('s5</li>');
    expect(r.html).not.toMatch(/s6<|series-7/);
  });
  test('a chart says what it shows', () => {
    const html = draw(
      'LineChart(["a", "b"], [Series("North", [1, 2]), Series("South", [3, -4])], 5)',
    ).html;
    expect(html).toContain(
      'aria-label="Line chart of North, South, 2 points from a to b, target 5"',
    );
  });
  test('a plan', () => {
    const r = draw(
      'Plan(1, 42, [Box("web-01", 0, 40, 1, 2, "Compute"), Box("UPS", 0, 0, 1, 2, "Power")], "U")',
    );
    expect(r.errors).toEqual([]);
    expect(r.html).toContain('U42<');
    expect(r.html).toContain('<li class="series-2"><span class="swatch"></span>Power</li>');
    expect(r.html).toContain('aria-label="Plan, 1 by 42, of web-01, UPS"');
  });
  test.each([
    ['Plan(1, 4, [Box("a", 0, 3, 1, 2)])', /Box "a" is outside/],
    ['Plan(1, 4, [Box("a", 0, 3, 1, 0)])', /Box "a" has no size/],
    ['Plan(0, 4, [])', /Plan/],
    ['Plan(1, 4, [Text("a")])', /takes Box/],
    ['Box("a", 0, 0, 1, 1)', /goes in a Plan/],
    ['BarChart(["a"], [Text("x")])', /takes Series/],
    ['BarChart(["a", "b"], [Series("x", [1])])', /2 labels/],
    ['BarChart(["a"], [Series("x", ["n/a"])])', /not a number/],
    ['Share(["a"], [0 - 1])', /negative/],
    ['Cells(41, 1, 1)', /Cells: cols/],
    ['Text({a: 1})', /Text: text/],
    ['Figure("x", [1, 2])', /value/],
    ['{a: 1}', /cannot be drawn/],
    ['Task("t1", true)', /App's tasks/],
    ['Slider("a", 5, 0, 1)', /\$x = 10 and Slider/],
    ['@Each(["weird"], "s", Badge("a", s))', /Badge: status/],
  ])('%s', (b, why) => expect(draw(b).errors.join()).toMatch(why));
  test('cells of text are numbers where a number goes', () => {
    expect(
      evaluateProgram(
        P(
          '$n = null\nroot = App([Cells($n, 2, 1), BarChart(["a"], [@Each([2026], "y", Series(y, [$n]))])], {})',
        ),
        { n: '4' },
      ).errors,
    ).toEqual([]);
  });
  test('tasks', () => {
    const t = (s: string) => evaluateProgram(P(`root = App([], {}, "", ${s})`), {});
    expect(t('[Task("t1", true), @Each([2], "n", Task("t" + n, false))]').tasks).toEqual([
      { id: 't1', done: true },
      { id: 't2', done: false },
    ]);
    expect(t('[Text("x")]').errors.join()).toMatch(/Task/);
  });
});

test('the version line', () => {
  const ok = (s: string) => evaluateProgram(`${s}root = App([], {a: 1})`, {}).outputs;
  for (const s of ['openui 1\n', '\n\n  openui 1 \r\n']) expect(ok(s)).toEqual({ a: 1 });
});

/** Programs of random pieces, and real ones with pieces changed: no crash, no hang, no markup. */
test('fuzz', { timeout: 120_000 }, () => {
  let seed = 7;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const real = [
    'cabin-load',
    'cabin-battery',
    'cabin-roof',
    'cabin-solar',
    'cabin-verdict',
    'sales',
    'rack',
  ].map((n) => read(`${n}.oui`));
  const bits = [
    ...real.join(' ').split(/\b/),
    '"<img src=x onerror=alert(1)>"',
    "'\"><script>'",
    '__proto__',
    'constructor',
    '@Each',
    '@Sum',
    '@Sort',
    '((',
    '[[',
    '{',
    '}',
    '\n',
    '=',
    '$',
    '\\',
    '"',
    '1e999',
    '-',
    '?',
    ':',
    '#',
  ];
  const inputs = {
    site,
    sun,
    appliances,
    load: { loadWh: 1 },
    sales: { rows: [{ Quarter: '<b>', North: '1', South: '2' }] },
    reserve: 0.2,
    battery_kwh: 10,
    load_wh: 1,
    evil: '"><img src=x onerror=alert(1)>',
  };
  const n = Number(process.env.FUZZ ?? 1500);
  let ran = 0;
  for (let i = 0; i < n; i++) {
    let s = real[rnd(real.length)] as string;
    for (let k = rnd(6); k >= 0; k--) {
      const at = rnd(s.length);
      s = s.slice(0, at) + (bits[rnd(bits.length)] as string) + s.slice(at + rnd(8));
    }
    const t = performance.now();
    const r = evaluateProgram(s.startsWith('openui 1') ? s : P(s), inputs);
    expect(performance.now() - t).toBeLessThan(1000);
    expect(r.html).not.toMatch(/<(img|script|b)\b|on\w+="/i);
    if (r.errors.length) expect(r.outputs).toEqual({});
    else ran++;
  }
  if (process.env.FUZZ) process.stderr.write(`fuzz: ${ran} of ${n} ran\n`);
  expect(ran).toBeGreaterThan(0);
});

test("a note's every table, where one is meant, says how to link one", () => {
  const r = evaluateProgram('openui 1\n$t = null\nroot = App([], {x: @Sum($t.rows.Cost)})', {
    t: [{ headers: ['Cost'], rows: [{ Cost: '1' }] }],
  });
  expect(r.errors[0]).toContain('path "0"');
});
