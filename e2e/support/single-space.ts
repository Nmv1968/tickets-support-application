import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { FIRST_SPACE } from './accounts';
import { selectorTitle, spaceStrip } from './spaces';

// What an installation with a single space shows: what the v1 did, to a member and to the superadmin
// who is one (docs/multi-tenant.md, Q16), who besides has the way to the console in the menu of their
// account. For the suites "fresh" and "upgrade", the two that never make a second space. Only reads.

/** Nothing on the screen names a space, nor goes to another one. */
async function expectNoSpace(page: Page): Promise<void> {
  await expect(page.getByText(FIRST_SPACE.name)).toHaveCount(0);
  await expect(spaceStrip(page)).toHaveCount(0);
  await expect(page.getByRole('link', { name: /espacio/i })).toHaveCount(0);
  await expect(selectorTitle(page)).toHaveCount(0);
}

/** What has the focus, as a screen reader names it. */
const focused = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const element = document.activeElement as HTMLElement;
    return (element.getAttribute('aria-label') ?? element.innerText).replace(/\s+/g, ' ').trim();
  });

/** From the login screen to the four screens, at the addresses of the v1 and with its words and its stops of the Tab key; a superadmin has one more, "Consola". */
export async function expectSingleSpace(page: Page, user: { username: string; password: string; name: string; superadmin?: boolean }): Promise<void> {
  const spacesNamed: string[] = [];
  page.on('request', (request) => {
    if ('x-space' in request.headers()) spacesNamed.push(request.url());
  });

  await page.goto('/');
  await expect(page).toHaveURL('/login');
  await page.getByLabel('Usuario').fill(user.username);
  await page.getByLabel('Contraseña').fill(user.password);
  await page.getByRole('button', { name: 'Ingresar', exact: true }).click();
  await expect(page).toHaveURL('/casos');
  await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();
  await expect(page.locator('[data-user]')).toContainText(user.name);
  await expect(page.locator('[data-space]')).toHaveText('Casos técnicos');
  // Connected, with everything it asks for first already on the screen.
  await expect(page.getByText('En vivo', { exact: true })).toBeVisible();
  await expectNoSpace(page);

  // From the top of the page: to the content, the four screens, the bell, what "En vivo" means, the
  // console for a superadmin and nobody else, the theme and the way out.
  const expected = [
    'Saltar al contenido',
    'Casos',
    'Tablero',
    'Dashboard',
    'Configuración',
    expect.stringMatching(/^Avisos: \d+ casos$/),
    'Ayuda sobre En vivo',
    ...(user.superadmin ? ['Consola'] : []),
    'Tema oscuro',
    'Salir',
  ];
  const stops: string[] = [];
  await page.reload();
  await expect(page.getByText('En vivo', { exact: true })).toBeVisible();
  for (let stop = 0; stop < expected.length; stop++) {
    await page.keyboard.press('Tab');
    stops.push(await focused(page));
  }
  expect(stops).toEqual(expected);

  for (const [screen, path] of [['Tablero', '/tablero'], ['Dashboard', '/dashboard'], ['Configuración', '/configuracion'], ['Casos', '/casos']] as const) {
    const link = page.getByRole('navigation', { name: 'Principal' }).getByRole('link', { name: screen });
    await expect(link).toHaveAttribute('href', path);
    await link.click();
    await expect(page).toHaveURL(path);
    await expect(page.getByRole('heading', { level: 1, name: screen === 'Casos' ? 'Casos de soporte' : screen })).toBeVisible();
    await expectNoSpace(page);
  }
  // On a phone, the same header as always: the bell, the theme and the way out; and the console, for a superadmin.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole('banner').getByRole('button')).toHaveCount(3);
  await expect(page.getByRole('banner').getByRole('link')).toHaveCount(user.superadmin ? 1 : 0);
  await expect(page.getByRole('link', { name: 'Consola' })).toHaveCount(user.superadmin ? 1 : 0);
  await expectNoSpace(page);

  // There is nothing to choose, and an address with a space goes on without it.
  await page.goto('/espacios');
  await expect(page).toHaveURL('/casos');
  await page.goto(`/o/${FIRST_SPACE.slug}/dashboard?archivados=1`);
  await expect(page).toHaveURL('/dashboard?archivados=1');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  if (!user.superadmin) {
    await page.goto('/consola');
    await expect(page).toHaveURL('/casos');
  }
  // And no request named one, not even then.
  expect(spacesNamed).toEqual([]);
}
