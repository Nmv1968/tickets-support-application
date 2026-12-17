import type { Page } from '@playwright/test';
import { FIRST_SPACE } from '../support/accounts';
import type { TestUser } from '../support/api';
import { ADMIN_PASSWORD, ADMIN_USERNAME } from '../support/env';
import { expect, test } from '../support/fixtures';
import { enterSpace, selectorTitle, spaceEntry, spaceStrip } from '../support/spaces';
import { announced, toast } from '../support/ui';

// Choosing a space, and what each person sees of the one they are in (docs/multi-tenant.md, phase 2).
// An installation with a single space shows nothing of this: support/single-space.ts, in the suites
// "fresh" and "upgrade".

/** The login screen, filled in by the person. */
async function logIn(page: Page, user: Pick<TestUser, 'username' | 'password'>): Promise<void> {
  await page.getByLabel('Usuario').fill(user.username);
  await page.getByLabel('Contraseña', { exact: true }).fill(user.password);
  await page.getByRole('button', { name: 'Ingresar', exact: true }).click();
}

test.describe('desde la pantalla de ingreso', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('quien está en varios espacios elige uno, pasa a otro, y el navegador recuerda el último', async ({ page, api, newUser, newSpace }) => {
    const space = await newSpace();
    const user = await newUser();
    await api.addMember(space, user, 'ADMIN');
    await space.api.createCompany('Empresa Demo');

    await page.goto('/');
    await logIn(page, user);
    await expect(page).toHaveURL('/espacios');
    // What had the focus, the button of the login, is gone.
    await expect(selectorTitle(page)).toBeFocused();
    await expect(page.getByText(`Entraste como ${user.name}`)).toBeVisible();
    // Each one with their role in it, and no other space of the installation.
    await expect(page.getByRole('list', { name: 'Espacios' }).getByRole('button')).toHaveCount(2);
    await expect(spaceEntry(page, FIRST_SPACE)).toContainText('Agente');
    await expect(spaceEntry(page, space)).toContainText('Administrador');

    // With the keyboard: the first Tab goes to the first space.
    await page.keyboard.press('Tab');
    await expect(page.getByRole('list', { name: 'Espacios' }).getByRole('button').first()).toBeFocused();
    await enterSpace(page, space);
    await expect(page.locator('[data-space]')).toHaveText(space.name);
    // A member has no notice over the screens: the menu says where they are.
    await expect(spaceStrip(page)).toBeHidden();

    // Another space is another page: nothing of the one before stays in it.
    await page.evaluate(() => ((window as unknown as { sameDocument: boolean }).sameDocument = true));
    await page.getByRole('link', { name: 'Cambiar de espacio' }).click();
    await expect(page).toHaveURL('/espacios');
    await expect(selectorTitle(page)).toBeFocused();
    await enterSpace(page, FIRST_SPACE);
    await expect(page.locator('[data-space]')).toHaveText(FIRST_SPACE.name);
    expect(await page.evaluate(() => 'sameDocument' in window)).toBe(false);

    // The addresses of before there were spaces go on to the last one used, as they were.
    await page.goto('/tablero');
    await expect(page).toHaveURL(`/o/${FIRST_SPACE.slug}/tablero`);
    await page.goto(`/o/${space.slug}/configuracion`);
    await expect(page.locator('[data-space]')).toHaveText(space.name);
    await page.goto('/casos?olvidados=1');
    await expect(page).toHaveURL(new RegExp(`/o/${space.slug}/casos`));
    await expect(page.getByRole('button', { name: /^Filtros/ })).toContainText('1');

    // So does the next login in this browser, to the same space.
    await page.getByRole('button', { name: 'Salir' }).click();
    await expect(page).toHaveURL('/login');
    await page.goto('/casos');
    await expect(page).toHaveURL('/login');
    await logIn(page, user);
    await expect(page).toHaveURL(`/o/${space.slug}/casos`);
  });

  test('un enlace sin espacio abre su pantalla en el que se elige, y uno de un espacio va a él tras ingresar', async ({ page, api, newUser, newSpace }) => {
    const space = await newSpace();
    const user = await newUser();
    await api.addMember(space, user);
    const company = await space.api.createCompany('Empresa Demo');
    const ticket = await space.api.createTicket({ companyId: company.id, description: 'Caso del enlace' });

    // Nobody has chosen in this browser yet, so the person does, and the link goes on from there.
    await page.goto(`/casos?caso=${ticket.code}`);
    await expect(page).toHaveURL('/login');
    await logIn(page, user);
    await expect(page).toHaveURL('/espacios');
    await spaceEntry(page, space).getByRole('button').click();
    await expect(page.getByRole('dialog', { name: `Caso ${ticket.code}` }).getByLabel('Descripción')).toHaveValue('Caso del enlace');
    await expect(page).toHaveURL(new RegExp(`/o/${space.slug}/casos`));

    await page.getByRole('dialog', { name: `Caso ${ticket.code}` }).getByRole('button', { name: 'Cerrar', exact: true }).click();
    await page.getByRole('button', { name: 'Salir' }).click();
    await expect(page).toHaveURL('/login');
    await page.goto(`/o/${space.slug}/tablero`);
    await expect(page).toHaveURL('/login');
    await logIn(page, user);
    await expect(page).toHaveURL(`/o/${space.slug}/tablero`);
  });

  test('el superadmin elige entre todos los espacios, y en cada uno un aviso dice que está como superadmin', async ({ page, newSpace }) => {
    const space = await newSpace();
    await page.goto('/');
    await logIn(page, { username: ADMIN_USERNAME, password: ADMIN_PASSWORD });

    await expect(page).toHaveURL('/espacios');
    // In the first one they are an administrator as well; in the other, only the superadmin.
    await expect(spaceEntry(page, FIRST_SPACE)).toContainText('Administrador');
    await expect(spaceEntry(page, space)).toContainText('Como superadmin');
    await enterSpace(page, space);
    await expect(spaceStrip(page)).toContainText(`Estás en ${space.name} como superadmin`);
    await expect(page.getByText('Todavía no hay casos.')).toBeVisible();

    // On every screen of it, with the way out, which is the one of the menu too.
    for (const screen of ['Tablero', 'Dashboard', 'Configuración']) {
      await page.getByRole('navigation', { name: 'Principal' }).getByRole('link', { name: screen }).click();
      await expect(page.getByRole('heading', { level: 1, name: screen })).toBeVisible();
      await expect(spaceStrip(page)).toContainText(`Estás en ${space.name} como superadmin`);
    }
    await expect(page.getByRole('link', { name: 'Cambiar de espacio' })).toBeVisible();
    await spaceStrip(page).getByRole('link', { name: 'Salir del espacio' }).click();
    await expect(page).toHaveURL('/espacios');
    await enterSpace(page, FIRST_SPACE);
    await expect(spaceStrip(page)).toContainText(`Estás en ${FIRST_SPACE.name} como superadmin`);
  });
});

test('quien está en un solo espacio ve su nombre, y no elige ni tiene a dónde cambiar', async ({ newUser, pageAs }) => {
  const page = await pageAs(await newUser());
  await page.goto('/');
  await expect(page).toHaveURL(`/o/${FIRST_SPACE.slug}/casos`);
  await expect(page.locator('[data-space]')).toHaveText(FIRST_SPACE.name);
  await expect(page.getByText('En vivo', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Cambiar de espacio' })).toHaveCount(0);

  // On a phone there is no menu to say it: a strip under the header does.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(spaceStrip(page)).toHaveText(FIRST_SPACE.name);
});

test('un espacio que no existe y uno ajeno dan el mismo aviso, y la lista para elegir', async ({ uid, newUser, newSpace, pageAs }) => {
  const space = await newSpace();
  const page = await pageAs(await newUser());
  for (const slug of [`no-existe-${uid}`, space.slug]) {
    await page.goto(`/o/${slug}/casos`);
    await expect(page).toHaveURL('/espacios');
    await expect(toast(page, 'Ese espacio no existe o no tienes acceso a él.')).toBeVisible();
    await expect(page.getByRole('list', { name: 'Espacios' }).getByRole('button')).toHaveCount(1);
    await expect(page.getByText(space.name)).toHaveCount(0);
  }
  await enterSpace(page, FIRST_SPACE);
});

test('un espacio suspendido se cierra para sus miembros, también con la pantalla abierta, y no para el superadmin', async ({ page: ofTheAdmin, api, newUser, newSpace, pageAs }) => {
  const space = await newSpace();
  const user = await newUser();
  await api.addMember(space, user);
  const page = await pageAs(user, { space: space.slug });
  await page.goto(`/o/${space.slug}/casos`);
  await expect(page.getByText('En vivo', { exact: true })).toBeVisible();

  // Nobody touches the page: its stream ends, and the web finds out by itself.
  await api.setSpaceStatus(space, 'SUSPENDED');
  await expect(page).toHaveURL('/espacios', { timeout: 20_000 });
  await expect(toast(page, 'Ese espacio no existe o no tienes acceso a él.')).toBeVisible();
  await expect(selectorTitle(page)).toBeFocused();
  // It is still theirs, and the list says why they cannot go in.
  await expect(spaceEntry(page, space)).toContainText('Suspendido');
  await expect(spaceEntry(page, space)).toContainText('No puedes entrar mientras esté suspendido.');
  await expect(spaceEntry(page, space).getByRole('button')).toHaveCount(0);
  await enterSpace(page, FIRST_SPACE);

  await ofTheAdmin.goto('/espacios');
  await expect(spaceEntry(ofTheAdmin, space)).toContainText('Suspendido');
  await enterSpace(ofTheAdmin, space);

  await api.setSpaceStatus(space, 'ACTIVE');
  await page.goto(`/o/${space.slug}/casos`);
  await expect(page.locator('[data-space]')).toHaveText(space.name);
});

test('a quien sacan de un espacio se le cierra la pantalla que tenía abierta, y sigue en los demás', async ({ api, newUser, newSpace, pageAs }) => {
  const space = await newSpace();
  const user = await newUser();
  await api.addMember(space, user);
  const page = await pageAs(user, { space: space.slug });
  await page.goto(`/o/${space.slug}/casos`);
  await expect(page.getByText('En vivo', { exact: true })).toBeVisible();

  await api.removeMember(space, user);
  await expect(page).toHaveURL('/espacios', { timeout: 20_000 });
  await expect(page.getByText(space.name)).toHaveCount(0);
  await enterSpace(page, FIRST_SPACE);
  // With a single one left there is nothing to change to.
  await expect(page.getByText('En vivo', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Cambiar de espacio' })).toHaveCount(0);
});

test('sin respuesta del servidor, la lista de espacios lo dice y se puede reintentar', async ({ api, newUser, newSpace, pageAs }) => {
  const space = await newSpace();
  const user = await newUser();
  await api.addMember(space, user);
  const page = await pageAs(user);
  await page.route('**/api/auth/spaces', (route) => route.abort());
  await page.goto('/');
  const error = page.getByRole('main').getByText(/^No se pudieron cargar tus espacios: /);
  await expect(error).toBeVisible();
  await expect(announced(page, 'assertive')).toContainText('No se pudieron cargar tus espacios: ');
  await page.unroute('**/api/auth/spaces');
  await page.getByRole('button', { name: 'Reintentar' }).click();
  await expect(spaceEntry(page, space)).toBeVisible();
  await expect(error).toHaveCount(0);
});
