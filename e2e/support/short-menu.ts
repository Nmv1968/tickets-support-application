import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

// The four screens on a short screen, behind "Menú" in the header: the same with a single space
// (support/single-space.ts) as with several (tests/short-screens.spec.ts).

export const PHONE_ON_ITS_SIDE = { width: 740, height: 360 };
export const ZOOMED_400 = { width: 320, height: 200 };
export const SHORT_SCREENS = [PHONE_ON_ITS_SIDE, ZOOMED_400];

/**
 * On the list of cases, with a screen of `size`: opens "Menú" with the keyboard, closes it, and goes to
 * Tablero with it. For a superadmin in a single space, it ends with the way to the console.
 */
export async function expectShortMenu(page: Page, size: { width: number; height: number }, superadmin = false): Promise<void> {
  await page.goto('/casos');
  await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();
  const menu = page.getByRole('banner').getByRole('button', { name: 'Menú' });
  const nav = page.getByRole('navigation', { name: 'Principal' });

  // No bar of tabs after the screen: the menu stands for it.
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expect(nav).toHaveCount(0);

  // From the top of the page with the keyboard: the skip link, the bell, the theme, "Salir", "Menú".
  await page.keyboard.press('Tab');
  for (let stop = 0; stop < 4; stop++) await page.keyboard.press('Tab');
  await expect(menu).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await expect(nav.getByRole('link')).toHaveText(['Casos', 'Tablero', 'Dashboard', 'Configuración', ...(superadmin ? ['Consola'] : [])]);
  await expect(nav.getByRole('link', { name: 'Casos' })).toHaveAttribute('aria-current', 'page');
  // Under the header, in sight without scrolling.
  const box = (await nav.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(size.height);

  // Escape closes it and leaves the focus on its button.
  await page.keyboard.press('Tab');
  await expect(nav.getByRole('link', { name: 'Casos' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(nav).toHaveCount(0);
  await expect(menu).toBeFocused();

  // A link pressed in it goes to its screen, and the menu closes.
  await menu.click();
  await nav.getByRole('link', { name: 'Tablero' }).click();
  await expect(page).toHaveURL(/\/tablero$/);
  await expect(page.getByRole('heading', { name: 'Tablero' })).toBeVisible();
  await expect(nav).toHaveCount(0);
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
}
