import { expect, test } from '@playwright/test';
import { signedIn } from './session';

/**
 * Renaming happens in place (shell/renaming), never through `window.prompt`:
 * the desktop app's webview has no JavaScript dialogs, and there `prompt()`
 * returns null without showing anything. The stub makes this browser the same.
 */

const BOARD = '01a01640-6b72-7d60-968b-88be186f9e00';

test('a board is renamed in place; Esc keeps the old name', async ({ page }) => {
  await signedIn(page);
  await page.addInitScript(() => {
    window.prompt = () => null;
  });
  let title = 'Old plans';
  const renames: string[] = [];
  const board = () => ({
    id: BOARD,
    title,
    ownerId: null,
    revision: 0,
    createdAt: '2026-11-19T00:00:00Z',
    updatedAt: '2026-11-19T00:00:00Z',
    createdByAgent: null,
  });
  await page.route(
    (url) => url.pathname === '/api/boards',
    (route) => route.fulfill({ json: [board()] }),
  );
  await page.route(`**/api/boards/${BOARD}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    title = (route.request().postDataJSON() as { title: string }).title;
    renames.push(title);
    await route.fulfill({ json: board() });
  });

  await page.goto('/');
  const row = page.getByRole('listitem').filter({ hasText: 'Old plans' });
  await row.hover();
  await row.getByRole('button', { name: 'rename' }).click();
  const field = page.getByRole('textbox', { name: 'Board name', exact: true });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('Old plans');
  await page.keyboard.press('Escape');
  await expect(field).toHaveCount(0);
  expect(renames).toEqual([]);

  await row.hover();
  await row.getByRole('button', { name: 'rename' }).click();
  await field.fill('Sprint 4');
  await page.keyboard.press('Enter');
  await expect.poll(() => renames).toEqual(['Sprint 4']);
  await expect(page.getByRole('link', { name: 'Sprint 4' })).toBeVisible();
});

test('a collection is renamed in place in the sidebar', async ({ page }) => {
  await signedIn(page);
  await page.addInitScript(() => {
    window.prompt = () => null;
  });
  const COLLECTION = '01a01640-6b72-7d60-968b-88be186f9e10';
  let name = 'Moodboard';
  const renames: string[] = [];
  await page.route(
    (url) => url.pathname === '/api/collections',
    (route) =>
      route.fulfill({
        json: [{ id: COLLECTION, name, assetCount: 3, createdAt: '2026-11-19T00:00:00Z' }],
      }),
  );
  await page.route(`**/api/collections/${COLLECTION}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    name = (route.request().postDataJSON() as { name: string }).name;
    renames.push(name);
    await route.fulfill({ json: { id: COLLECTION, name, assetCount: 3 } });
  });

  await page.goto('/library');
  const sidebar = page.getByRole('button', { name: 'Sidebar' });
  if ((await page.getByRole('button', { name: 'Rename Moodboard' }).count()) === 0)
    await sidebar.click();
  await page.getByRole('button', { name: 'Rename Moodboard' }).click({ force: true });
  const field = page.getByRole('textbox', { name: 'Collection name', exact: true });
  await expect(field).toBeFocused();
  await field.fill('References');
  await page.keyboard.press('Enter');
  await expect.poll(() => renames).toEqual(['References']);
});

test('the share panel closes on Esc and on a press outside it', async ({ page }) => {
  const BOARD_ID = '01a01640-6b72-7d60-968b-88be186f9e20';
  await signedIn(page, undefined, { sharingEnabled: true });
  await page.route(`**/api/boards/${BOARD_ID}/snapshot`, (route) =>
    route.fulfill({ json: { revision: 1, items: [], groups: [], links: [], people: {} } }),
  );
  await page.route(`**/api/boards/${BOARD_ID}/shares`, (route) => route.fulfill({ json: [] }));

  await page.goto(`/boards/${BOARD_ID}`);
  const share = page.getByRole('button', { name: /^Share/ });
  await share.click();
  await expect(share).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(share).toHaveAttribute('aria-expanded', 'false');

  await share.click();
  await expect(share).toHaveAttribute('aria-expanded', 'true');
  const canvas = await page.locator('canvas').first().boundingBox();
  if (!canvas) throw new Error('no canvas');
  await page.mouse.click(canvas.x + 40, canvas.y + canvas.height - 40);
  await expect(share).toHaveAttribute('aria-expanded', 'false');
});
