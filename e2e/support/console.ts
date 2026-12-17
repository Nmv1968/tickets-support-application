import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { FIRST_SPACE } from './accounts';
import type { Api, Space, TestUser } from './api';
import type { TestSpace } from './fixtures';
import { walkTransfers } from './imports';
import { trackApi } from './screens';
import { chooseOption } from './ui';

// The console of the superadmins (docs/multi-tenant.md, phases 3, 5 and 6): its four screens, at /consola, and
// the one of the import (support/imports.ts), which Espacios leads to.

export type ConsoleScreen = 'Espacios' | 'Usuarios' | 'Asistentes' | 'Auditoría';

const SCREENS: Readonly<Record<ConsoleScreen, { path: string; title: string; list: string }>> = {
  Espacios: { path: '/consola/espacios', title: 'Espacios', list: 'Espacios' },
  Usuarios: { path: '/consola/usuarios', title: 'Usuarios', list: 'Usuarios' },
  Asistentes: { path: '/consola/asistentes', title: 'Asistentes MCP', list: 'Asistentes por espacio' },
  Auditoría: { path: '/consola/auditoria', title: 'Auditoría', list: 'Eventos de auditoría' },
};

/** The way to one of the screens, in the menu of the console or in the bar a phone has in its place. */
export const consoleLink = (page: Page, screen: ConsoleScreen): Locator => page.getByRole('navigation', { name: 'Consola' }).getByRole('link', { name: screen });

/** Opens one of the screens at its address, with its list read. */
export async function openConsole(page: Page, screen: ConsoleScreen): Promise<void> {
  const { path, title, list } = SCREENS[screen];
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
  await expect(page.getByRole('list', { name: list, exact: true })).toBeVisible();
}

/** The row of a space, in Espacios and in Asistentes. */
export const spaceRow = (page: Page, space: Pick<Space, 'slug'>): Locator => page.locator(`li[data-space="${space.slug}"]`);

/** The row of a user, in Usuarios. */
export const userRow = (page: Page, user: { username: string }): Locator => page.locator(`li[data-user="${user.username}"]`);

/** The same, after looking them up: the list comes by pages, and the stack of "chromium" has the users of every test. */
export async function findUser(page: Page, user: { username: string }): Promise<Locator> {
  await page.getByRole('searchbox', { name: 'Buscar usuarios' }).fill(user.username);
  await expect(page.getByRole('list', { name: 'Usuarios' }).getByRole('listitem')).toHaveCount(1);
  await expect(userRow(page, user)).toBeVisible();
  return userRow(page, user);
}

/** Answers the question the console asks before it does something, named by its title, with one of its buttons. */
export async function answer(page: Page, title: string, button: string): Promise<void> {
  const question = page.getByRole('alertdialog', { name: title });
  await question.getByRole('button', { name: button, exact: true }).click();
  await expect(question).toBeHidden();
}

/**
 * What the guards of accessibility and layout look at in the console, made by each test for itself: names
 * with and without spaces at their longest, and a space and a user in each state.
 */
export interface ConsoleShowcase {
  uid: string;
  /** With an assistant. */
  long: Space;
  /** Without one. */
  noSpaces: Space;
  suspended: Space;
  /** Shown as being deleted (`watchConsole`): by itself it would be gone before anybody looks. */
  going: Space;
  /** In three spaces, with the longest name. */
  user: TestUser;
}

/** The longest name there may be, with a word longer than a phone is wide. */
const longest = (text: string): string => text.padEnd(80, 'm');

/** `api`, as a superadmin of the test: the passwords of these users are told from the limit of nobody else. */
export async function makeConsoleShowcase(api: Api, uid: string, newSpace: (name?: string) => Promise<TestSpace>): Promise<ConsoleShowcase> {
  const long = await newSpace(longest(`Soporte de la región norte y la costa ${uid} `).trim());
  const [noSpaces, suspended, going] = [await newSpace(longest(`Distribuidora${uid}`)), await newSpace(), await newSpace()];
  await api.setSpaceStatus(suspended, 'SUSPENDED');
  await api.send('POST', `/api/admin/spaces/${long.id}/assistant`);

  const make = async (number: number, name: string): Promise<TestUser> => {
    const user = { username: `consola.${uid}.${number}`, name, password: `temporal-${uid}` };
    await api.send('POST', '/api/admin/users', user);
    const { items } = await api.get<{ items: { id: number }[] }>(`/api/admin/users?q=${user.username}`);
    return { ...user, id: items[0].id };
  };
  const user = await make(1, longest(`María de los Ángeles ${uid}`));
  for (const space of [long, noSpaces, suspended]) await api.addMember(space, user, 'ADMIN');
  const [inactive, superadmin] = [await make(2, `Persona Inactiva ${uid}`), await make(3, `Otro Superadmin ${uid}`)];
  await api.send('PATCH', `/api/admin/users/${inactive.id}`, { active: false });
  await api.makeSuperadmin(superadmin);
  return { uid, long, noSpaces, suspended, going, user };
}

/**
 * Leaves in the lists of spaces of `page` only the ones of the showcase and the first one, as the screens
 * would be with them alone: the rest are of the tests that run beside, and come and go. Before its first page.
 */
export async function watchConsole(page: Page, { long, noSpaces, suspended, going }: ConsoleShowcase): Promise<void> {
  await trackApi(page);
  const shown = new Set([FIRST_SPACE, long, noSpaces, suspended, going].map(({ id }) => id));
  await page.route('**/api/admin/spaces', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const spaces = (await (await route.fetch()).json()) as { id: number }[];
    await route.fulfill({ json: spaces.filter(({ id }) => shown.has(id)).map((space) => ({ ...space, deleting: space.id === going.id })) });
  });
  await page.route('**/api/admin/assistants', async (route) => {
    const entries = (await (await route.fetch()).json()) as { space: { id: number } }[];
    await route.fulfill({ json: entries.filter(({ space }) => shown.has(space.id)) });
  });
}

/**
 * Goes through the console: its screens, with everything there is to say in each, and its dialogs, with
 * what is wrong in their fields. `look` is called at each one, with its name for a failure, and the dialog
 * when it is one. It leaves things as they were, but for a new password of an assistant.
 */
export async function walkConsole(page: Page, showcase: ConsoleShowcase, look: (screen: string, dialog?: '[role=dialog]' | '[role=alertdialog]') => Promise<void>): Promise<void> {
  const { uid, long, noSpaces, suspended, going, user } = showcase;
  const dialog = page.getByRole('dialog');
  const question = page.getByRole('alertdialog');
  const cancel = async (): Promise<void> => {
    await page.keyboard.press('Escape');
    await expect(question).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
  };

  await openConsole(page, 'Espacios');
  await expect(spaceRow(page, suspended).getByText('Suspendido')).toBeVisible();
  await expect(spaceRow(page, going)).toContainText('Eliminando…');
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await expect(page.locator('#space-name-error')).toBeVisible();
  await expect(page.locator('#space-slug-error')).toBeVisible();
  await look('los espacios de la consola');
  await spaceRow(page, long).getByRole('button', { name: /^Eliminar / }).click();
  await dialog.getByRole('button', { name: 'Eliminar espacio' }).click();
  await expect(page.locator('#delete-space-error')).toBeVisible();
  await look('la pregunta antes de eliminar un espacio', '[role=dialog]');
  await cancel();
  await spaceRow(page, long).getByRole('button', { name: /^Suspender / }).click();
  await expect(question).toBeVisible();
  await look('la pregunta antes de suspender un espacio', '[role=alertdialog]');
  await cancel();
  await walkTransfers(page, long, look);

  await openConsole(page, 'Usuarios');
  await page.getByRole('searchbox', { name: 'Buscar usuarios' }).fill(uid);
  // The three of the showcase, the assistant, and the superadmin who looks.
  await expect(page.getByRole('list', { name: 'Usuarios' }).getByRole('listitem')).toHaveCount(5);
  await expect(page.getByText('Inactivo', { exact: true })).toBeVisible();
  await expect(page.getByText('Asistente MCP', { exact: true })).toBeVisible();
  await look('los usuarios de la consola');
  await page.getByRole('button', { name: 'Nuevo usuario' }).click();
  await chooseOption(dialog.getByRole('combobox', { name: 'Espacio', exact: true }), long.name);
  await dialog.getByRole('button', { name: 'Crear usuario' }).click();
  await expect(page.locator('#new-password-error')).toBeVisible();
  await look('el usuario nuevo con campos que faltan', '[role=dialog]');
  await cancel();
  await userRow(page, user).getByRole('button', { name: /^Espacios de / }).click();
  await dialog.getByRole('button', { name: 'Agregar' }).click();
  await expect(dialog.getByText('Elige el espacio.')).toBeVisible();
  await look('los espacios de un usuario', '[role=dialog]');
  await cancel();
  await userRow(page, user).getByRole('button', { name: /^Restablecer contraseña de / }).click();
  await dialog.getByRole('button', { name: 'Restablecer contraseña' }).click();
  await expect(page.locator('#reset-error')).toBeVisible();
  await look('el diálogo para restablecer una contraseña', '[role=dialog]');
  await cancel();

  await openConsole(page, 'Asistentes');
  await look('los asistentes de la consola');
  await spaceRow(page, noSpaces).getByRole('button', { name: /^Crear asistente de / }).click();
  await dialog.getByLabel('Usuario').fill('no es un usuario');
  await dialog.getByRole('button', { name: 'Crear asistente' }).click();
  await expect(page.locator('#assistant-error')).toBeVisible();
  await look('el asistente nuevo con un usuario que no vale', '[role=dialog]');
  await cancel();
  await spaceRow(page, long).getByRole('button', { name: /^Nueva contraseña del asistente de / }).click();
  await question.getByRole('button', { name: 'Cambiar contraseña' }).click();
  await expect(dialog.locator('[data-password]')).toBeVisible();
  await look('la contraseña de un asistente', '[role=dialog]');
  await page.keyboard.press('Escape');
  // With the keyboard: at 400 % the notice of the new password is over the button.
  await question.getByRole('button', { name: 'Cerrar', exact: true }).press('Enter');
  await expect(dialog).toHaveCount(0);

  await openConsole(page, 'Auditoría');
  // Of the showcase, with its longest names and one of its rows open. The alerts are of the whole installation, over the list.
  await chooseOption(page.getByRole('combobox', { name: 'Espacio', exact: true }), long.name);
  await expect(page.locator('[data-audit] [data-space]').first()).toHaveText(long.name);
  await expect(page.locator('[data-audit] [data-space]').filter({ hasNotText: long.name })).toHaveCount(0);
  await page.locator('[data-audit] summary').first().click();
  await look('la auditoría de la consola');
}

/** On "Cambia tu contraseña", as who entered with the password the console gave them: with its button pressed and nothing written. */
export async function openChangePassword(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page).toHaveURL('/cambiar-contrasena');
  await page.getByRole('button', { name: 'Cambiar contraseña' }).click();
  await expect(page.locator('#change-current-error')).toBeVisible();
}
