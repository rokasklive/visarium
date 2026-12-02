import { expect, type Page, test } from '@playwright/test';
import { signedIn } from './session';

/**
 * The context menu and the tools around it (canvas/context-menu, canvas/arrange,
 * canvas/camera-navigation, canvas/item-refs, canvas/links, canvas/shortcut-legend).
 */

const BOARD = '01a01640-6b72-7d60-968b-88be186f9000';
const id = (n: number) => `01a01640-6b72-7d60-968b-88be186f90${String(n).padStart(2, '0')}`;
const NOTE = id(1);
const FLOW = id(2);
const LIST = id(3);
const LINK = id(9);

interface Op {
  type: string;
  [k: string]: unknown;
}

const item = (itemId: string, ref: string, x: number, y: number, z: number, content: unknown) => ({
  id: itemId,
  ref,
  transform: { x, y, width: 240, height: 120, rotation: 0 },
  z,
  revision: 0,
  content,
});

const ITEMS = [
  item(NOTE, 'n1', -350, -80, 1, { kind: 'note', source: '# Plan\n\nWrite it down.' }),
  item(FLOW, 'd2', 0, -80, 2, {
    kind: 'diagram',
    lang: 'mermaid',
    source: 'flowchart LR\n  Client --> Server',
  }),
  item(LIST, 'c3', 350, -80, 3, {
    kind: 'checklist',
    title: 'Build',
    tasks: [{ id: 't1', text: 'Keys', state: 'todo' }],
  }),
];

async function stubBoard(
  page: Page,
  links: unknown[] = [],
  items: unknown[] = ITEMS,
  groups: unknown[] = [],
) {
  const posted: Op[] = [];
  await page.route(`**/api/boards/${BOARD}/snapshot`, (route) =>
    route.fulfill({ json: { revision: 1, items, groups, links, people: {} } }),
  );
  await page.route(`**/api/boards/${BOARD}/operations`, async (route) => {
    const body = route.request().postDataJSON() as { operations: { body: Op }[] };
    for (const { body: op } of body.operations) posted.push(op);
    await route.fulfill({
      json: { revision: 1 + posted.length, operations: body.operations.map((o) => o.body) },
    });
  });
  return posted;
}

type Box = { x: number; y: number; width: number; height: number };

async function open(page: Page) {
  await page.goto(`/boards/${BOARD}`);
  await expect(page.getByTestId('canvas-stats')).toBeVisible();
  for (const i of [NOTE, FLOW, LIST]) {
    await page.waitForFunction(
      (n) =>
        (window as unknown as { __objects?: { layout(id: string): unknown } }).__objects?.layout(n),
      i,
    );
  }
  // Drawn at their laid-out size, and still: a click aimed before that misses.
  let last = '';
  await expect
    .poll(async () => {
      const now = JSON.stringify(await Promise.all([NOTE, FLOW, LIST].map((i) => rectOf(page, i))));
      const still = now === last;
      last = now;
      return still;
    })
    .toBe(true);
}

/** An item's box on screen, from Konva (the board opens fitted, so world zero is not the centre). */
async function rectOf(page: Page, nodeId: string): Promise<Box> {
  const r = await page.evaluate((n) => {
    const stage = (
      window as unknown as {
        Konva: {
          stages: {
            container(): HTMLElement;
            findOne(s: string): { getClientRect(): Box } | undefined;
          }[];
        };
      }
    ).Konva.stages[0];
    const c = stage?.container().getBoundingClientRect();
    const b = stage?.findOne(`#${n}`)?.getClientRect();
    return c && b ? { x: c.x + b.x, y: c.y + b.y, width: b.width, height: b.height } : null;
  }, nodeId);
  if (!r) throw new Error(`no node ${nodeId}`);
  return r;
}
const mid = (b: Box) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
const menu = (page: Page) => page.getByTestId('context-menu');
const stats = (page: Page) => page.getByTestId('canvas-stats');
const ofType = (posted: Op[], type: string) => posted.filter((op) => op.type === type);

async function emptySpot(page: Page) {
  const flow = await rectOf(page, FLOW);
  return { x: flow.x + flow.width / 2, y: flow.y + flow.height + 140 };
}

test.beforeEach(async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await signedIn(page);
});

test('right-click opens the empty-board menu; Esc closes it; Ctrl+click opens nothing', async ({
  page,
}) => {
  await stubBoard(page);
  await open(page);
  const at = await emptySpot(page);

  await page.mouse.click(at.x, at.y, { button: 'right' });
  await expect(menu(page)).toBeVisible();
  const items = menu(page).getByRole('menuitem');
  await expect(items.first()).toBeFocused();
  for (const name of [
    'New note here',
    'New diagram here',
    'New checklist here',
    'Add images…',
    'Select all',
    'Fit board',
  ]) {
    await expect(menu(page).getByRole('menuitem', { name })).toBeVisible();
  }
  await expect(menu(page).getByRole('menuitemradio', { name: 'Show all links' })).toBeVisible();
  await expect(menu(page).getByRole('menuitem', { name: 'Select all' })).toContainText('A');

  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);

  // macOS reports Ctrl+click as a context click with ctrlKey set.
  await page.keyboard.down('Control');
  await page.mouse.click(at.x, at.y, { button: 'right' });
  await page.keyboard.up('Control');
  await expect(menu(page)).toHaveCount(0);
});

test('right-click an item: it is selected, the menu is its own, type-ahead finds Duplicate', async ({
  page,
}) => {
  const posted = await stubBoard(page);
  await open(page);
  const note = mid(await rectOf(page, NOTE));

  await page.mouse.click(note.x, note.y, { button: 'right' });
  await expect(stats(page)).toContainText('1 selected');
  await expect(menu(page).getByRole('menuitem', { name: 'Edit source' })).toBeVisible();
  await expect(menu(page).getByRole('menuitem', { name: 'Crop' })).toHaveCount(0);
  // Frame is in its slot but cannot act: disabled, with its reason.
  await expect(menu(page).getByRole('menuitem', { name: 'Frame' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );

  await page.keyboard.press('d');
  await expect(menu(page).getByRole('menuitem', { name: 'Duplicate' })).toBeFocused();
  await page.keyboard.press('d');
  await expect(menu(page).getByRole('menuitem', { name: 'Delete' })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Home');
  await page.keyboard.type('d');
  await page.keyboard.press('Enter');
  await expect(menu(page)).toHaveCount(0);
  await expect(stats(page)).toContainText('4 items');
  await expect.poll(() => ofType(posted, 'item.create').length).toBe(1);
});

test('the menu flips at the window edge, and the press that closes it does not select', async ({
  page,
}) => {
  await stubBoard(page);
  await open(page);
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('no viewport');
  const at = { x: viewport.width - 4, y: (await emptySpot(page)).y };

  await page.mouse.click(at.x, at.y, { button: 'right' });
  const box = await menu(page).boundingBox();
  expect(box && box.x + box.width).toBeLessThanOrEqual(viewport.width);

  const note = mid(await rectOf(page, NOTE));
  await page.mouse.click(note.x, note.y);
  await expect(menu(page)).toHaveCount(0);
  await expect(stats(page)).toContainText('0 selected');
});

test('Shift+F10 opens the item menu beside the selection', async ({ page }) => {
  await stubBoard(page);
  await open(page);
  const list = mid(await rectOf(page, LIST));
  await page.mouse.click(list.x, list.y);
  await page.keyboard.press('Shift+F10');
  await expect(menu(page).getByRole('menuitem', { name: 'Copy ref' })).toBeVisible();
});

test('a link menu chooses a type directly and reverses the link', async ({ page }) => {
  const posted = await stubBoard(page, [
    {
      id: LINK,
      from: { itemId: NOTE, element: null },
      to: { itemId: FLOW, element: null },
      linkType: 'describes',
    },
  ]);
  await open(page);
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __objects: { links(): unknown[] } }).__objects.links().length,
      ),
    )
    .toBe(1);
  // The note and the diagram sit side by side on one line, so the link runs
  // straight between their facing edges.
  const n = await rectOf(page, NOTE);
  const f = await rectOf(page, FLOW);
  const on = { x: (n.x + n.width + f.x) / 2, y: (mid(n).y + mid(f).y) / 2 };

  await page.mouse.click(on.x, on.y, { button: 'right' });
  await expect(menu(page).getByRole('menuitemradio', { name: 'describes' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await menu(page).getByRole('menuitemradio', { name: 'depends-on' }).click();
  await expect
    .poll(() => ofType(posted, 'link.set'))
    .toEqual([{ type: 'link.set', linkId: LINK, linkType: 'depends-on' }]);

  await page.mouse.click(on.x, on.y, { button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Reverse direction' }).click();
  await expect.poll(() => ofType(posted, 'link.add').length).toBe(1);
  const added = ofType(posted, 'link.add')[0] as unknown as {
    from: { itemId: string };
    to: { itemId: string };
  };
  expect(added.from.itemId).toBe(FLOW);
  expect(added.to.itemId).toBe(NOTE);
  expect(ofType(posted, 'link.delete')).toHaveLength(1);
});

test('a task menu blocks a task', async ({ page }) => {
  const posted = await stubBoard(page);
  await open(page);
  const layout = await page.evaluate(
    (n) =>
      (
        window as unknown as {
          __objects: {
            layout(id: string): { width: number; hits: { kind: string; rect: Box }[] };
          };
        }
      ).__objects.layout(n),
    LIST,
  );
  const box = await rectOf(page, LIST);
  const hit = layout.hits.find((h) => h.kind === 'task-text');
  if (!hit) throw new Error('no task');
  const k = box.width / layout.width;
  await page.mouse.click(
    box.x + (hit.rect.x + 4) * k,
    box.y + (hit.rect.y + hit.rect.height / 2) * k,
    {
      button: 'right',
    },
  );
  await menu(page).getByRole('menuitemradio', { name: 'Blocked' }).click();
  await expect
    .poll(() => ofType(posted, 'task.set').map((op) => [op.taskId, op.state]))
    .toEqual([['t1', 'blocked']]);
});

test('R copies refs; Copy ref on a diagram element copies the element', async ({ page }) => {
  await stubBoard(page);
  await open(page);
  const note = mid(await rectOf(page, NOTE));
  const list = mid(await rectOf(page, LIST));
  await page.mouse.click(note.x, note.y);
  await page.keyboard.down('Shift');
  await page.mouse.click(list.x, list.y);
  await page.keyboard.up('Shift');
  await page.keyboard.press('r');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('n1 c3');

  const server = await page.evaluate(
    (n) =>
      (
        window as unknown as {
          __objects: { layout(id: string): { width: number; elements: Record<string, Box> } };
        }
      ).__objects.layout(n),
    FLOW,
  );
  const flow = await rectOf(page, FLOW);
  const r = server.elements.Server as Box;
  const k = flow.width / server.width;
  await page.mouse.click(flow.x + (r.x + r.width / 2) * k, flow.y + (r.y + r.height / 2) * k, {
    button: 'right',
  });
  await menu(page).getByRole('menuitem', { name: 'Copy ref' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('d2#Server');
});

test('Link these two links a pair; Link to… lands on the next click', async ({ page }) => {
  const posted = await stubBoard(page);
  await open(page);
  const note = mid(await rectOf(page, NOTE));
  const flow = mid(await rectOf(page, FLOW));
  const list = mid(await rectOf(page, LIST));

  await page.mouse.click(list.x, list.y);
  await page.keyboard.down('Shift');
  await page.mouse.click(flow.x, flow.y);
  await page.keyboard.up('Shift');
  await page.mouse.click(flow.x, flow.y, { button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Link these two' }).click();
  await expect
    .poll(() =>
      ofType(posted, 'link.add').map((op) => [
        (op.from as { itemId: string }).itemId,
        (op.to as { itemId: string }).itemId,
        op.linkType,
      ]),
    )
    .toEqual([[LIST, FLOW, 'implements']]);

  await page.keyboard.press('Escape');
  await page.mouse.click(note.x, note.y, { button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Link to…' }).click();
  await page.mouse.move(list.x, list.y, { steps: 4 });
  await page.mouse.click(list.x, list.y);
  await expect.poll(() => ofType(posted, 'link.add').length).toBe(2);
  const second = ofType(posted, 'link.add')[1] as unknown as {
    from: { itemId: string };
    to: { itemId: string };
  };
  expect([second.from.itemId, second.to.itemId]).toEqual([NOTE, LIST]);
});

test('group and stacking keys, and align from the menu', async ({ page }) => {
  const posted = await stubBoard(page);
  await open(page);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+g');
  await expect.poll(() => ofType(posted, 'group.create').length).toBe(1);
  await page.keyboard.press('ControlOrMeta+Shift+g');
  await expect.poll(() => ofType(posted, 'group.delete').length).toBe(1);

  const note = mid(await rectOf(page, NOTE));
  await page.keyboard.press('Escape');
  await page.mouse.click(note.x, note.y);
  await page.keyboard.press('Shift+BracketRight');
  await expect.poll(() => ofType(posted, 'item.z').map((op) => op.itemId)).toEqual([NOTE]);

  await page.keyboard.press('ControlOrMeta+a');
  await page.mouse.click(note.x, note.y, { button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Align and distribute' }).click();
  // They stand side by side, so aligning their left edges moves two of them.
  await page.getByTestId('context-submenu').getByRole('menuitem', { name: 'Align left' }).click();
  await expect.poll(() => ofType(posted, 'item.transform').length).toBeGreaterThan(0);
});

test('a plain scroll pans, a pinch zooms, and the setting makes the wheel zoom', async ({
  page,
}) => {
  await stubBoard(page);
  await open(page);
  const zoom = async () => /(\d+)%/.exec((await stats(page).textContent()) ?? '')?.[1];
  const at = await emptySpot(page);
  await page.mouse.move(at.x, at.y);
  const before = await zoom();
  const note0 = await rectOf(page, NOTE);

  await page.mouse.wheel(120, 0);
  await expect.poll(async () => (await rectOf(page, NOTE)).x).toBeLessThan(note0.x - 50);
  expect(await zoom()).toBe(before);

  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -200);
  await page.keyboard.up('Control');
  await expect.poll(zoom).not.toBe(before);

  await page.keyboard.press('0');
  await expect.poll(zoom).toBe('100');
  await page.keyboard.press('=');
  await expect.poll(zoom).toBe('125');

  await page.evaluate(() => localStorage.setItem('visarium.wheelZooms', 'on'));
  await page.reload();
  await open(page);
  const z0 = await zoom();
  await page.mouse.move(at.x, at.y);
  await page.mouse.wheel(0, -300);
  await expect.poll(zoom).not.toBe(z0);
});

test('? hides and shows the legend, remembered', async ({ page }) => {
  await stubBoard(page);
  await open(page);
  const legend = page.getByTestId('shortcut-legend');
  await expect(legend).toBeVisible();
  await expect(legend).toContainText('Alt + drag');
  await page.keyboard.press('?');
  await expect(legend).toHaveCount(0);
  await page.reload();
  await open(page);
  await expect(legend).toHaveCount(0);
  await page.keyboard.press('?');
  await expect(legend).toBeVisible();
});

/** Whether a snap guide is drawn: a visible two-point line (there are no links here). */
const guideShown = (page: Page) =>
  page.evaluate(() => {
    const stage = (
      window as unknown as {
        Konva: { stages: { find(s: string): { visible(): boolean; points(): number[] }[] }[] };
      }
    ).Konva.stages[0];
    return stage?.find('Line').some((l) => l.visible() && l.points().length === 4) ?? false;
  });

for (const free of [false, true]) {
  test(`dragging near another item ${free ? 'with ⌘/Ctrl held does not snap' : 'snaps to its edge and draws a guide'}`, async ({
    page,
  }) => {
    const posted = await stubBoard(page);
    await open(page);
    const note = await rectOf(page, NOTE);
    const flow = await rectOf(page, FLOW);
    // Down below the diagram, its left edge 3px off the diagram's.
    const from = mid(note);
    const dx = flow.x - note.x + 3;
    const dy = flow.height + 80;
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + dx / 2, from.y + dy / 2, { steps: 4 });
    if (free) await page.keyboard.down('Control');
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 4 });
    expect(await guideShown(page)).toBe(!free);
    await page.mouse.up();
    if (free) await page.keyboard.up('Control');
    expect(await guideShown(page)).toBe(false);
    await expect.poll(() => ofType(posted, 'item.transform').length).toBe(1);
    const off = Math.abs((await rectOf(page, NOTE)).x - flow.x);
    if (free) expect(off).toBeGreaterThan(2);
    else expect(off).toBeLessThan(0.5);
  });
}

for (const free of [false, true]) {
  test(`a resize handle ${free ? 'with ⌘/Ctrl held does not snap' : 'snaps to another item edge'}`, async ({
    page,
  }) => {
    const posted = await stubBoard(page);
    await open(page);
    const flow = await rectOf(page, FLOW);
    const note = await rectOf(page, NOTE);
    await page.mouse.click(mid(note).x, mid(note).y);
    const grip = await page.evaluate(() => {
      const stage = (
        window as unknown as {
          Konva: {
            stages: {
              container(): HTMLElement;
              findOne(s: string): { getAbsolutePosition(): { x: number; y: number } } | undefined;
            }[];
          };
        }
      ).Konva.stages[0];
      const c = stage?.container().getBoundingClientRect();
      const a = stage?.findOne('.middle-right')?.getAbsolutePosition();
      return c && a ? { x: c.x + a.x, y: c.y + a.y } : null;
    });
    if (!grip) throw new Error('no handle');
    await page.mouse.move(grip.x, grip.y);
    await page.mouse.down();
    await page.mouse.move(grip.x + 40, grip.y, { steps: 4 });
    if (free) await page.keyboard.down('Control');
    await page.mouse.move(flow.x - 4, grip.y, { steps: 6 });
    await page.mouse.up();
    if (free) await page.keyboard.up('Control');
    await expect.poll(() => ofType(posted, 'item.transform').length).toBeGreaterThan(0);
    const after = await rectOf(page, NOTE);
    const off = Math.abs(after.x + after.width - flow.x);
    if (free) expect(off).toBeGreaterThan(2);
    else expect(off).toBeLessThan(1);
  });
}

test('distribute evens the gaps and keeps the ends', async ({ page }) => {
  const posted = await stubBoard(
    page,
    [],
    [
      item(NOTE, 'n1', -350, -80, 1, ITEMS[0]?.content),
      item(FLOW, 'd2', -60, -80, 2, ITEMS[1]?.content),
      item(LIST, 'c3', 350, -80, 3, ITEMS[2]?.content),
    ],
  );
  await open(page);
  const note = mid(await rectOf(page, NOTE));
  await page.keyboard.press('ControlOrMeta+a');
  await page.mouse.click(note.x, note.y, { button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Align and distribute' }).click();
  await page
    .getByTestId('context-submenu')
    .getByRole('menuitem', { name: 'Distribute horizontally' })
    .click();
  await expect.poll(() => ofType(posted, 'item.transform').map((op) => op.itemId)).toEqual([FLOW]);
  const moved = ofType(posted, 'item.transform')[0]?.transform as { x: number };
  expect(moved.x).toBeCloseTo(0, 3);
});

test('] goes one step past an overlapping item; ⇧] takes two to the front in order', async ({
  page,
}) => {
  const content = ITEMS[0]?.content;
  const posted = await stubBoard(
    page,
    [],
    [
      item(NOTE, 'n1', -60, 0, 1, content),
      item(FLOW, 'n2', 0, 0, 2, content),
      item(LIST, 'n3', 60, 0, 3, content),
    ],
  );
  await open(page);
  const a = await rectOf(page, NOTE);
  // Only the bottom note reaches this far left.
  await page.mouse.click(a.x + 20, mid(a).y);
  await expect(stats(page)).toContainText('1 selected');
  await page.keyboard.press('BracketRight');
  await expect.poll(() => ofType(posted, 'item.z').length).toBe(1);
  const step = ofType(posted, 'item.z')[0] as unknown as { itemId: string; z: number };
  expect(step.itemId).toBe(NOTE);
  expect(step.z).toBeGreaterThan(2);
  expect(step.z).toBeLessThan(3);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => ofType(posted, 'item.z').length).toBe(2);

  const b = await rectOf(page, FLOW);
  await page.mouse.click(a.x + 20, mid(a).y);
  await page.keyboard.down('Shift');
  await page.mouse.click(b.x + b.width - 80, mid(b).y);
  await page.keyboard.up('Shift');
  posted.length = 0;
  await page.keyboard.press('Shift+BracketRight');
  await expect.poll(() => ofType(posted, 'item.z').length).toBe(2);
  const zs = Object.fromEntries(ofType(posted, 'item.z').map((o) => [o.itemId, o.z as number]));
  const ids = Object.keys(zs);
  expect(ids).toContain(NOTE);
  const other = ids.find((i) => i !== NOTE) as string;
  expect(zs[NOTE] as number).toBeLessThan(zs[other] as number);
});

const oneLink = (n = 1) =>
  Array.from({ length: n }, (_, i) => ({
    id: id(9 + i),
    from: { itemId: NOTE, element: null },
    to: { itemId: FLOW, element: null },
    linkType: ['describes', 'comments', 'implements'][i],
  }));

async function onLink(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __objects: { links(): unknown[] } }).__objects.links().length,
      ),
    )
    .toBeGreaterThan(0);
  const n = await rectOf(page, NOTE);
  const f = await rectOf(page, FLOW);
  return { x: (n.x + n.width + f.x) / 2, y: (mid(n).y + mid(f).y) / 2 };
}

test('a link menu opens over another selection, and one undo takes a reverse back', async ({
  page,
}) => {
  const posted = await stubBoard(page, oneLink());
  await open(page);
  const list = mid(await rectOf(page, LIST));
  await page.mouse.click(list.x, list.y);
  const on = await onLink(page);
  await page.mouse.click(on.x, on.y, { button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Reverse direction' }).click();
  await expect.poll(() => ofType(posted, 'link.add').length).toBe(1);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => ofType(posted, 'link.add').length).toBe(2);
  const back = ofType(posted, 'link.add')[1] as unknown as { from: { itemId: string } };
  expect(back.from.itemId).toBe(NOTE);
  expect(ofType(posted, 'link.delete')).toHaveLength(2);
});

test('one line standing for several links has a menu of its own', async ({ page }) => {
  await stubBoard(page, oneLink(3));
  await open(page);
  const on = await onLink(page);
  await page.mouse.click(on.x, on.y, { button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Show its 3 links' }).click();
  await expect(stats(page)).toContainText('1 selected');
});

test('Esc and a press on empty board each cancel Link to…', async ({ page }) => {
  const posted = await stubBoard(page);
  await open(page);
  const note = mid(await rectOf(page, NOTE));
  const list = mid(await rectOf(page, LIST));
  const empty = await emptySpot(page);
  const start = async () => {
    await page.mouse.click(note.x, note.y, { button: 'right' });
    await menu(page).getByRole('menuitem', { name: 'Link to…' }).click();
  };
  await start();
  await page.keyboard.press('Escape');
  await page.mouse.click(list.x, list.y);
  await start();
  await page.mouse.click(empty.x, empty.y);
  await page.mouse.click(list.x, list.y);
  await page.waitForTimeout(400);
  expect(ofType(posted, 'link.add')).toEqual([]);
});

test('a text field keeps the platform menu', async ({ page }) => {
  await stubBoard(page);
  await open(page);
  const note = mid(await rectOf(page, NOTE));
  await page.mouse.dblclick(note.x, note.y);
  const field = page.locator('textarea').first();
  await expect(field).toBeVisible();
  const blocked = await field.evaluate((el) => {
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    el.dispatchEvent(e);
    return e.defaultPrevented;
  });
  expect(blocked).toBe(false);
  await expect(menu(page)).toHaveCount(0);
});

test('0 is opacity with a selection and leaves the zoom alone', async ({ page }) => {
  const posted = await stubBoard(page);
  await open(page);
  await page.keyboard.press('=');
  const zoom = async () => /(\d+)%/.exec((await stats(page).textContent()) ?? '')?.[1];
  const before = await zoom();
  expect(before).not.toBe('100');
  const note = mid(await rectOf(page, NOTE));
  await page.mouse.click(note.x, note.y);
  await page.keyboard.press('5');
  await page.keyboard.press('0');
  await expect
    .poll(() =>
      ofType(posted, 'item.appearance').map((o) => (o.appearance as { opacity: number }).opacity),
    )
    .toEqual([0.5, 1]);
  expect(await zoom()).toBe(before);
});

test('Paste here places text and images where the menu opened, and is off with nothing to paste', async ({
  page,
}) => {
  const posted = await stubBoard(page);
  await open(page);
  const at = await emptySpot(page);
  const paste = menu(page).getByRole('menuitem', { name: 'Paste here' });

  await page.evaluate(() => navigator.clipboard.writeText(''));
  await page.mouse.click(at.x, at.y, { button: 'right' });
  await expect(paste).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');

  await page.evaluate(() => navigator.clipboard.writeText('# From the clipboard'));
  await page.mouse.click(at.x, at.y, { button: 'right' });
  await expect(paste).not.toHaveAttribute('aria-disabled', 'true');
  await paste.click();
  // The pointer moving on does not take the paste with it.
  await page.mouse.move(40, 300);
  await expect(stats(page)).toContainText('4 items');
  await expect.poll(() => ofType(posted, 'item.create').length).toBe(1);

  await page.keyboard.press('Escape');
  const before = await page.evaluate(() =>
    (
      window as unknown as { Konva: { stages: { find(s: string): { id(): string }[] }[] } }
    ).Konva.stages[0]
      ?.find('Image')
      .map((n) => n.id()),
  );
  await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 120;
    c.height = 80;
    c.getContext('2d')?.fillRect(0, 0, 120, 80);
    const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b as Blob), 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  });
  const spot = { x: at.x - 260, y: at.y + 40 };
  await page.mouse.click(spot.x, spot.y, { button: 'right' });
  await paste.click();
  await expect(stats(page)).toContainText('5 items');
  const fresh = async () =>
    page.evaluate(
      (old) =>
        (
          window as unknown as {
            Konva: {
              stages: {
                container(): HTMLElement;
                find(s: string): { id(): string; getClientRect(): Box }[];
              }[];
            };
          }
        ).Konva.stages[0]
          ?.find('Image')
          .filter((n) => n.id() && !old?.includes(n.id()))
          .map((n) => n.id()),
      before,
    );
  await expect.poll(async () => (await fresh())?.length).toBe(1);
  const placed = mid(await rectOf(page, ((await fresh()) as string[])[0] as string));
  expect(Math.abs(placed.x - spot.x)).toBeLessThan(2);
  expect(Math.abs(placed.y - spot.y)).toBeLessThan(2);
});

test('⌘X copies then deletes; when the copy is refused nothing is deleted and it says why', async ({
  page,
}) => {
  const posted = await stubBoard(page);
  await open(page);
  const note = mid(await rectOf(page, NOTE));
  const list = mid(await rectOf(page, LIST));

  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new DOMException('no', 'NotAllowedError'));
  });
  await page.mouse.click(note.x, note.y);
  await page.keyboard.press('ControlOrMeta+x');
  await expect(page.getByTestId('interchange-notice')).toContainText('did not allow clipboard');
  await expect(stats(page)).toContainText('3 items');
  expect(ofType(posted, 'item.delete')).toEqual([]);

  await page.evaluate(() => {
    delete (navigator.clipboard as { writeText?: unknown }).writeText;
  });
  await page.mouse.click(list.x, list.y);
  await page.keyboard.press('ControlOrMeta+x');
  await expect.poll(() => ofType(posted, 'item.delete').map((o) => o.itemId)).toEqual([LIST]);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('# Build\n- [ ] Keys');
});

test('the menu is usable from the keyboard alone, submenu included', async ({ page }) => {
  const posted = await stubBoard(page);
  await open(page);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Shift+F10');
  await expect(menu(page)).toBeVisible();
  await page.keyboard.type('a');
  await expect(menu(page).getByRole('menuitem', { name: 'Align and distribute' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  const sub = page.getByTestId('context-submenu');
  await expect(sub.getByRole('menuitem', { name: 'Align left' })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(sub).toHaveCount(0);
  await expect(menu(page).getByRole('menuitem', { name: 'Align and distribute' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect(menu(page)).toHaveCount(0);
  await expect.poll(() => ofType(posted, 'item.transform').length).toBeGreaterThan(0);
  // The board has its keys back.
  await page.keyboard.press('Escape');
  await expect(stats(page)).toContainText('0 selected');
});

test('R on one whole group copies the group ref', async ({ page }) => {
  await stubBoard(
    page,
    [],
    ITEMS.map((i, n) => (n < 2 ? { ...i, groupId: id(50) } : i)),
    [
      {
        id: id(50),
        ref: 'g1',
        label: null,
        frame: false,
        collides: false,
        memberIds: [NOTE, FLOW],
      },
    ],
  );
  await open(page);
  const note = mid(await rectOf(page, NOTE));
  await page.mouse.click(note.x, note.y);
  await expect(stats(page)).toContainText('2 selected');
  await page.keyboard.press('r');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('g1');
});
