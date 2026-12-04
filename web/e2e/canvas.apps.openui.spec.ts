import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import {
  call,
  dblclickItem,
  idsOf,
  newBoard,
  rectOf,
  SERVER,
  showBoard,
  xsrf,
} from './apps-server';
import { canvasApps, canvasBox } from './session';

/**
 * Programs (canvas/app-language, canvas/app-components) against a real server.
 *
 * Run with `just e2e-apps`, which starts the server and sets VISARIUM_E2E_SERVER.
 */
test.skip(!SERVER, 'needs a real server: run `just e2e-apps`');

const prog = (n: string) =>
  readFileSync(new URL(`./fixtures/apps/${n}.oui`, import.meta.url), 'utf8');

const load = [
  ['Fridge', 'Kitchen', 45, 24],
  ['Induction hob', 'Kitchen', 1800, 0.75],
  ['LED lights', 'Light', 60, 5],
  ['Laptop', 'Work', 65, 6],
  ['Starlink', 'Work', 50, 10],
  ['Water pump', 'Water', 400, 0.5],
  ['Ceiling fan', 'Comfort', 35, 8],
  ['Electric blanket', 'Comfort', 60, 6],
];
const sun = [1.8, 2.6, 3.6, 4.6, 5.2, 5.6, 5.8, 5.2, 4.2, 3.0, 1.9, 1.5];
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

test('the cabin chain runs, cascades, and its cards match its live views', async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 2400, height: 1300 });
  const request = page.request;
  await canvasApps(page);
  const bad: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') bad.push(m.text());
  });
  page.on('pageerror', (e) => bad.push(String(e)));
  const out: string[] = [];
  page.on('request', (r) => {
    if (!r.url().startsWith(SERVER) && /^https?:/.test(r.url())) out.push(r.url());
  });
  await page.goto(SERVER);
  const board = await newBoard(page, 'Cabin');
  const b = { board };
  const make = (kind: string, args: Record<string, unknown>) =>
    call(request, 'item_create', { ...b, kind, ...args });
  const site = (panels: number) =>
    `---\npanels: ${panels}\npanel_watts: 400\nbattery_kwh: 10\nroof_width_m: 9\nroof_depth_m: 5\n---\n# Site`;
  await make('note', {
    source: `# Appliances\n\n| Appliance | Category | Watts | Hours |\n|---|---|---|---|\n${load.map((r) => `| ${r.join(' | ')} |`).join('\n')}`,
  });
  await make('note', { source: site(8), right_of: 'n1' });
  await make('note', {
    source: `# Sun\n\n| Month | Sun hours |\n|---|---|\n${months.map((m, i) => `| ${m} | ${sun[i]} |`).join('\n')}`,
    right_of: 'n2',
  });
  await make('checklist', {
    title: 'Ready?',
    tasks: ['Darkest month', 'Two days', 'No big loads', 'Panels fit'],
    right_of: 'n3',
  });
  for (const [i, [n, title]] of [
    ['cabin-load', 'Daily load'],
    ['cabin-solar', 'Sun against need'],
    ['cabin-battery', 'Autonomy'],
    ['cabin-roof', 'Roof'],
    ['cabin-verdict', 'Verdict'],
  ].entries())
    await call(request, 'app_create', {
      ...b,
      title,
      html: prog(n as string),
      ...(i === 0 ? { below: 'n1' } : { right_of: `a${i}` }),
      ...(n === 'cabin-verdict' ? { link: { type: 'updates', to: 'c1' } } : {}),
    });
  const feed = (from: string, to: string, name: string, view: string, path?: string) =>
    call(request, 'link', {
      ...b,
      from,
      to,
      type: 'feeds',
      view,
      name,
      ...(path ? { path } : {}),
    });
  // What is not yet connected is said before anything runs.
  expect(await call(request, 'item_read', { ...b, ref: 'a1' })).toContain('appliances');
  await feed('n1', 'a1', 'appliances', 'tables', '0');
  await feed('n2', 'a2', 'site', 'frontmatter');
  await feed('n3', 'a2', 'sun', 'tables', '0');
  await feed('a1', 'a2', 'load', 'outputs');
  await feed('n2', 'a3', 'battery_kwh', 'frontmatter', 'battery_kwh');
  await feed('a1', 'a3', 'load_wh', 'outputs', 'loadWh');
  await feed('n2', 'a4', 'site', 'frontmatter');
  await feed('a2', 'a5', 'solar', 'outputs');
  await feed('a3', 'a5', 'battery', 'outputs');
  await feed('a1', 'a5', 'load', 'outputs');
  await feed('a4', 'a5', 'roof', 'outputs');

  const id = await idsOf(page, board);
  const apps = ['a1', 'a2', 'a3', 'a4', 'a5'];
  await showBoard(page, board, apps.map(id));
  const overview = () => call(request, 'board_read', b);
  await expect
    .poll(overview, { timeout: 40_000 })
    .toMatch(/a5 +app "Verdict" · fresh · v\d+: .*ready=false/);
  expect(await overview()).toMatch(/a1 .*loadWh=4460/);
  expect(await overview()).toMatch(/a2 .*worstRatio=0\.84/);
  expect(await overview()).toMatch(/a3 .*days=1\.8/);
  const list = await call(request, 'item_read', { ...b, ref: 'c1' });
  expect(list).toMatch(/c1\/t1 \[blocked\][\s\S]*c1\/t3 \[done\][\s\S]*c1\/t4 \[done\]/);

  // A person edits the site note: everything downstream repairs itself.
  const edit = async (source: string, itemId: string) => {
    const r = await request.post(`${SERVER}/api/boards/${board}/operations`, {
      headers: await xsrf(page),
      data: {
        operations: [
          {
            operationId: crypto.randomUUID(),
            baseRevision: 0,
            body: { type: 'item.source', itemId, source },
          },
        ],
      },
    });
    expect(r.ok(), await r.text()).toBe(true);
  };
  await edit(site(20), id('n2'));
  await expect
    .poll(
      async () => {
        const o = await overview();
        return /a4 .*wanted=20/.test(o) && /a5 .* fresh /.test(o);
      },
      { timeout: 30_000, intervals: [200] },
    )
    .toBe(true);
  expect(await call(request, 'item_read', { ...b, ref: 'c1' })).toMatch(
    /c1\/t1 \[done\][\s\S]*c1\/t4 \[blocked\]/,
  );

  // Each card is the picture the live view draws.
  type Snap = { items: { ref: string; output?: { version: number; card?: string | null } }[] };
  const cards = async () =>
    (
      (await (await request.get(`${SERVER}/api/boards/${board}/snapshot`)).json()) as Snap
    ).items.filter((i) => apps.includes(i.ref) && i.output?.card);
  await expect.poll(async () => (await cards()).length, { timeout: 10_000 }).toBe(5);
  const live = page.locator('[data-testid="app-view"]');
  await expect(page.locator('[data-testid="app-lang"]').first()).toBeVisible();
  const pictures = await live.evaluateAll((els) =>
    els.map((e) => [
      (e as HTMLElement).dataset.itemId ?? '',
      e.querySelector('[data-testid="app-lang"]')?.shadowRoot?.querySelector('.vk-body')
        ?.textContent ?? '',
    ]),
  );
  const stored = await cards();
  expect(pictures.length).toBeGreaterThan(0);
  for (const [item, text] of pictures) {
    const ref = apps.find((a) => id(a) === item);
    const card = stored.find((c) => c.ref === ref)?.output?.card ?? '';
    const cardText = await page.evaluate(
      (h) => new DOMParser().parseFromString(h, 'text/html').body.textContent ?? '',
      card,
    );
    expect(cardText, ref).toBe(text);
    // Every mark where the live view has it, and a size to see.
    const marks = await page.evaluate(
      ({ h, i }) => {
        const geo = (r: ParentNode) =>
          [...r.querySelectorAll('svg *, input')].map((e) =>
            ['x', 'y', 'width', 'height', 'type', 'value'].map((a) => e.getAttribute(a)).join(),
          );
        const body = document.querySelector(
          `[data-item-id="${i}"] [data-testid="app-lang"]`,
        )?.shadowRoot;
        return {
          live: body ? geo(body) : [],
          card: geo(new DOMParser().parseFromString(h, 'text/html')),
          flat: [...(body?.querySelectorAll('rect.mark') ?? [])].filter(
            (e) => e.getBoundingClientRect().width < 1,
          ).length,
        };
      },
      { h: card, i: item as string },
    );
    expect(marks.card, ref).toEqual(marks.live);
    expect(marks.flat, ref).toBe(0);
  }
  // Zoomed out, every app is its card; still nothing asked of anyone else.
  const box = await canvasBox(page);
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.wheel(0, 3000);
  await expect(live).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(bad).toEqual([]);
  expect(out).toEqual([]);
});

test('a slider is kept, a typo says why, a runaway ends, and the board goes on', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 2400, height: 1300 });
  const request = page.request;
  await canvasApps(page);
  await page.goto(SERVER);
  const board = await newBoard(page, 'Limits');
  const b = { board };
  const app = (title: string, html: string, extra = {}) =>
    call(request, 'app_create', { ...b, title, html, ...extra });
  await app('Autonomy', prog('cabin-battery'), { literals: { battery_kwh: 10, load_wh: 4000 } });
  await app('Typo', 'openui 1\n$t = null\nroot = App([], {v: $t.watss})', {
    literals: { t: { watts: 1 } },
    right_of: 'a1',
  });
  await app(
    'Runaway',
    `openui 1\nroot = App(a24, {})\na0 = [1, 1]\n${Array.from({ length: 24 }, (_, i) => `a${i + 1} = [a${i}, a${i}]`).join('\n')}`,
    { right_of: 'a2' },
  );
  // Inside every static limit, and slow all the same: the deadline's case.
  await app(
    'Slow',
    'openui 1\n$x = null\nroot = App([], {v: @Count(@Each($x, "i", @Each($x, "j", @Sum($x) + i + j)))})',
    { right_of: 'a3', literals: { x: Array.from({ length: 900 }, (_, i) => i) } },
  );
  const id = await idsOf(page, board);
  await showBoard(page, board, ['a1', 'a2', 'a3', 'a4'].map(id));
  const overview = () => call(request, 'board_read', b);
  await expect.poll(overview, { timeout: 40_000 }).toMatch(/a1 .*days=2/);
  await expect.poll(overview, { timeout: 40_000 }).toMatch(/a2 .*error.*no "watss"/);
  await expect.poll(overview, { timeout: 40_000 }).toMatch(/a3 .*error.*too large/);
  await expect.poll(overview, { timeout: 60_000 }).toMatch(/a4 .*error/);

  // The reserve slider: selected, dragged by keyboard, kept as a literal, rerun.
  const r = await rectOf(page, id('a1'));
  await page.mouse.click(r.x + r.width / 2, r.y + 10);
  await page.waitForTimeout(700);
  const slider = page.locator(`[data-item-id="${id('a1')}"] input[type=range]`);
  await expect(slider).toHaveValue('0.2');
  await slider.fill('0.4');
  await expect.poll(overview, { timeout: 20_000 }).toMatch(/a1 .*days=1\.5/);
  expect(await call(request, 'item_read', { ...b, ref: 'a1' })).toMatch(/reserve.*0\.4/);
});

/** A board of its own, with Canvas apps on. */
async function start(page: Page, title: string) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await canvasApps(page);
  await page.goto(SERVER);
  const board = await newBoard(page, title);
  const b = { board };
  return {
    board,
    b,
    tool: (name: string, args: Record<string, unknown> = {}) =>
      call(page.request, name, { ...b, ...args }),
    app: (title: string, html: string, extra = {}) =>
      call(page.request, 'app_create', { ...b, title, html, ...extra }),
    note: (source: string, extra = {}) =>
      call(page.request, 'item_create', { ...b, kind: 'note', source, ...extra }),
    overview: () => call(page.request, 'board_read', b),
  };
}

test('a control is dragged, stepped from the keyboard, undone, and shut when it is linked', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { board, tool, app, note, overview } = await start(page, 'Controls');
  await app('Autonomy', prog('cabin-battery'), { literals: { battery_kwh: 10, load_wh: 4000 } });
  await note('---\nreserve: 0.3\n---\n# Reserve', { right_of: 'a1' });
  await app('Linked', prog('cabin-battery'), {
    literals: { battery_kwh: 10, load_wh: 4000 },
    right_of: 'n1',
  });
  await tool('link', {
    from: 'n1',
    to: 'a2',
    type: 'feeds',
    view: 'frontmatter',
    path: 'reserve',
    name: 'reserve',
  });
  await app(
    'Sales',
    'openui 1\nroot = App([BarChart(["Q1", "Q2"], [Series("North", [1, 2]), Series("South", [3, 4])]), Plan(2, 2, [Box("Core", 0, 0, 1, 1)])], {})',
    { right_of: 'a2' },
  );
  const id = await idsOf(page, board);
  await showBoard(page, board, ['a1', 'a2', 'a3'].map(id));
  await expect.poll(overview, { timeout: 30_000 }).toMatch(/a2 .*days=1\.8/);
  await expect.poll(overview).toMatch(/a1 .*days=2/);
  const of = (ref: string) => page.locator(`[data-item-id="${id(ref)}"]`);

  // Read by role, before anything is selected.
  await expect(of('a3').getByRole('img', { name: /North.*South/ })).toBeVisible();
  await expect(of('a3').getByRole('img', { name: /Core/ })).toBeVisible();
  const slider = of('a1').getByRole('slider', { name: 'Reserve' });
  await expect(slider).toHaveAttribute('tabindex', '-1');

  const sets: unknown[] = [];
  page.on('request', (r) => {
    if (!r.url().endsWith('/operations') || r.method() !== 'POST') return;
    for (const o of (r.postDataJSON() as { operations: { body: { type: string } }[] }).operations)
      if (o.body.type === 'app.set') sets.push(o.body);
  });
  const r = await rectOf(page, id('a1'));
  await page.mouse.click(r.x + r.width / 2, r.y + 10);
  await expect(slider).toHaveAttribute('tabindex', '0');

  // Dragged: redrawn as it moves, written once, when let go.
  const s = await slider.boundingBox();
  if (!s) throw new Error('no slider');
  await page.mouse.move(s.x + s.width * 0.4, s.y + s.height / 2);
  await page.mouse.down();
  await page.mouse.move(s.x + s.width * 0.6, s.y + s.height / 2, { steps: 4 });
  await page.mouse.move(s.x + s.width * 0.99, s.y + s.height / 2, { steps: 6 });
  await expect(of('a1').getByText('1.3')).toBeVisible();
  expect(sets).toHaveLength(0);
  await page.mouse.up();
  await expect.poll(overview, { timeout: 20_000 }).toMatch(/a1 .*days=1\.3/);
  expect(sets).toHaveLength(1);
  // The board was not dragged with it.
  expect((await rectOf(page, id('a1'))).x).toBeCloseTo(r.x, 0);

  // Stepped.
  await slider.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(overview, { timeout: 20_000 }).toMatch(/a1 .*days=1\.4/);
  expect(sets).toHaveLength(2);

  // Undone, one change at a time.
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(overview, { timeout: 20_000 }).toMatch(/a1 .*days=1\.3/);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(overview, { timeout: 20_000 }).toMatch(/a1 .*days=2/);
  await expect(slider).toHaveValue('0.2');

  // Linked: the note's value, and shut.
  const linked = of('a2').getByRole('slider', { name: 'Reserve' });
  await expect(linked).toHaveValue('0.3');
  await expect(linked).toBeDisabled();
});

test('a program waits for its inputs, and runs when they are linked', async ({ page }) => {
  const { board, tool, app, note, overview } = await start(page, 'Waiting');
  await note('---\nsum: 40\n---\n# Policy');
  await app(
    'Double',
    'openui 1\n$sum = null\nroot = App([Figure("Double", $sum * 2)], {x: $sum * 2})',
    {
      right_of: 'n1',
    },
  );
  const id = await idsOf(page, board);
  await showBoard(page, board, [id('a1')]);
  await page.waitForTimeout(3000);
  expect(await overview()).toMatch(/a1 .*waiting for inputs \(sum\)/);
  await expect(page.locator(`[data-item-id="${id('a1')}"]`)).toContainText('waiting for sum');
  await tool('link', {
    from: 'n1',
    to: 'a1',
    type: 'feeds',
    view: 'frontmatter',
    path: 'sum',
    name: 'sum',
  });
  await expect.poll(overview, { timeout: 20_000 }).toMatch(/a1 .*fresh.*x=80/);
});

test('with no sandbox, programs run on screen and off, and only pages say what they need', async ({
  page,
}) => {
  await page.route('**/api/meta', async (route) => {
    const r = await route.fetch();
    await route.fulfill({ json: { ...(await r.json()), appsOrigin: null } });
  });
  const { board, tool, app, overview } = await start(page, 'No sandbox');
  await app('Page', '<!doctype html><html><body>page</body></html>', { run: 'manual' });
  await app('Program', 'openui 1\nroot = App([Text("hi")], {x: 1})', {
    right_of: 'a1',
    run: 'manual',
  });
  const id = await idsOf(page, board);
  await showBoard(page, board, ['a1', 'a2'].map(id));
  await expect(page.locator(`[data-item-id="${id('a2')}"] [data-testid="app-lang"]`)).toBeVisible();
  expect(await tool('app_run', { ref: 'a1' })).toMatch(/^needs_viewer/);
  expect(await tool('app_run', { ref: 'a2' })).toContain('x=1');
  // Off screen too.
  await app('Away', 'openui 1\nroot = App([Text("hi")], {y: 2})', { below: 'a2', run: 'manual' });
  const box = await canvasBox(page);
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.wheel(0, 5000);
  await expect(page.getByTestId('app-view')).toHaveCount(0);
  expect(await tool('app_run', { ref: 'a3' })).toContain('y=2');
  expect(await overview()).toMatch(/a3 .*y=2/);
  await page.getByRole('button', { name: 'Fit' }).click();

  await dblclickItem(page, id('a1'), true);
  await expect(page.getByTestId('no-sandbox')).toContainText('needs a sandbox origin');
  await page.keyboard.press('Escape');
  await dblclickItem(page, id('a2'), true);
  await expect(page.getByTestId('app-inspector')).toBeVisible();
  await expect(page.getByTestId('no-sandbox')).toHaveCount(0);
  await expect(
    page.getByTestId('app-inspector').getByRole('button', { name: 'Run' }),
  ).toBeVisible();
});

test('the inspector checks a program, refuses a broken save and keeps the text', async ({
  page,
}) => {
  const { board, app, tool } = await start(page, 'Checks');
  const good = 'openui 1\n$t = null\nroot = App([Figure("X", $t.watts)], {x: $t.watts})';
  await app('Checks', good, { literals: { t: { watt: 1 } } });
  const id = await idsOf(page, board);
  await showBoard(page, board, [id('a1')]);
  const inspector = page.getByTestId('app-inspector');
  // A run error, in the program's words.
  await expect
    .poll(() => tool('item_read', { ref: 'a1' }), { timeout: 20_000 })
    .toContain('there is no "watts"');
  await dblclickItem(page, id('a1'), true);
  await expect(inspector).toContainText('there is no "watts" (there is: watt)');
  const source = inspector.getByTestId('inspector-source');
  const alert = inspector.getByRole('alert');
  for (const [broken, why] of [
    [good.replace('Figure', 'Figur'), /line 3: .*Figur/],
    [good.replace('[Figure', '[[Figure'), /line 3/],
  ] as const) {
    await source.fill(broken);
    await expect(alert).toContainText(why);
    await inspector.getByTestId('inspector-close').click();
    await expect(inspector).toBeVisible();
    await expect(source).toHaveValue(broken);
    expect(await tool('item_read', { ref: 'a1', source: true })).toContain(good);
  }
  await source.fill(good.replaceAll('watts', 'watt'));
  await expect(alert).toHaveCount(0);
  await inspector.getByTestId('inspector-close').click();
  await expect(inspector).toHaveCount(0);
  await expect
    .poll(() => tool('item_read', { ref: 'a1', source: true }), { timeout: 20_000 })
    .toMatch(/\$t\.watt\b/);
});
