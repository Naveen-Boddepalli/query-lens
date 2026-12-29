import { expect, test } from '@playwright/test';
import { ROUTES } from './support/routes.ts';

/**
 * Skipping the header (WCAG 2.4.1, *Bypass Blocks*). axe passes a page that merely has headings, so it never said that
 * most pages had no `main` landmark and none had a skip link.
 */

// The study page is a kiosk with no header to skip (`Layout.tsx`).
const WITH_HEADER = ROUTES.filter((r) => r !== '/study');

test('every page has exactly one main landmark', async ({ page }) => {
  test.setTimeout(180_000);
  for (const route of ROUTES) {
    await page.goto(route);
    await expect(page.getByRole('main'), route).toHaveCount(1);
    // What the page is, not only its frame, is inside it.
    await expect(page.getByRole('main').getByRole('heading').first(), route).toBeVisible();
  }
});

test('the first Tab on every page is Skip to content', async ({ page }) => {
  test.setTimeout(180_000);
  for (const route of WITH_HEADER) {
    await page.goto(route);
    await expect(page.getByRole('main').getByRole('heading').first(), route).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to content' }), route).toBeFocused();
  }
});

for (const width of [1280, 360]) {
  test(`it shows on focus, moves past the header, and leaves the address alone — ${String(width)} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/tools/hash-index');
    await expect(page.getByRole('heading', { name: 'Hash index', exact: false }).first()).toBeVisible();
    const link = page.getByRole('link', { name: 'Skip to content' });
    await page.keyboard.press('Tab');
    await expect(link).toBeInViewport({ ratio: 1 });
    const before = page.url();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('main')).toBeFocused();
    expect(page.url()).toBe(before);

    // The next stop is inside the page, not back in the header.
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.querySelector('main')!.contains(document.activeElement))).toBe(true);
    await expect(link).not.toBeInViewport({ ratio: 1 });
  });
}
