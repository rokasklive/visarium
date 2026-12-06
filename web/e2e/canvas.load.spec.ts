import { expect, test } from '@playwright/test';
import { signedIn } from './session';

/**
 * Opening a board with many links holds no frame long (canvas/links): routing
 * goes in slices across frames, links not yet routed drawn as plain curves.
 * Done in one frame, this board's routing holds one frame for about 900 ms.
 *
 * The limit is loose on purpose: a dev build on a CI runner is slow, and what
 * this guards against is a stall many times over it, not a few milliseconds.
 */

const BOARD = '01a01640-6b72-7d60-968b-88be186f7e00';
const COLS = 10;
const ROWS = 8;
const LONGEST_FRAME_MS = 400;

const id = (n: number) => `01a01640-6b72-7d60-968b-${(0x88be186f8000 + n).toString(16)}`;

const items = Array.from({ length: COLS * ROWS }, (_, n) => ({
  id: id(n),
  transform: {
    x: (n % COLS) * 320 - (COLS * 320) / 2,
    y: Math.floor(n / COLS) * 220 - (ROWS * 220) / 2,
    width: 200,
    height: 100,
    rotation: 0,
  },
  z: 1,
  revision: 0,
  content: { kind: 'note', source: `Note ${n}` },
}));

// Each note to three others across the board, so routes cross and bend.
const links = items.flatMap((_, n) =>
  [7, 23, 41].map((step, k) => ({
    id: id(1000 + n * 3 + k),
    from: { itemId: id(n), element: null },
    to: { itemId: id((n + step) % items.length), element: null },
    linkType: 'depends-on',
  })),
);

test.beforeEach(async ({ page }) => {
  await signedIn(page);
  await page.addInitScript(() => {
    const frames: number[] = [];
    (window as unknown as { __frames: number[] }).__frames = frames;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) frames.push(e.duration);
    }).observe({ type: 'long-animation-frame', buffered: true });
  });
  await page.route(`**/api/boards/${BOARD}/snapshot`, (route) =>
    route.fulfill({ json: { revision: 1, items, groups: [], links, people: {} } }),
  );
});

test(`a board of ${COLS * ROWS} notes and ${links.length} links opens without a long frame`, async ({
  page,
}) => {
  await page.goto(`/boards/${BOARD}`);
  await expect(page.getByTestId('canvas-stats')).toContainText(`${items.length} items`);
  const hook = () =>
    page.evaluate(
      () => (window as unknown as { __objects?: { links(): unknown[] } }).__objects?.links().length,
    );
  await expect.poll(hook).toBe(links.length);
  // Routing done: a second with no long frame at all.
  const frames = () => page.evaluate(() => (window as unknown as { __frames: number[] }).__frames);
  let seen = -1;
  await expect
    .poll(
      async () => {
        const n = (await frames()).length;
        const still = n === seen;
        seen = n;
        return still;
      },
      { intervals: [1000] },
    )
    .toBe(true);

  const longest = Math.max(0, ...(await frames()));
  expect(longest, `longest frame ${Math.round(longest)} ms`).toBeLessThan(LONGEST_FRAME_MS);
});
