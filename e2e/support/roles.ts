import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { RoleChoice, TestUser } from './api';
import type { TestSpace } from './fixtures';
import { PNG, closeSelect, makeShowcase, openBell, openBoard, openFullCase, openList, openSelect, openSettingsTab, settled } from './screens';
import type { Showcase } from './screens';
import { chooseOption } from './ui';

// The screens of the roles of a team for the guards (tests/accessibility.spec.ts, tests/responsive.spec.ts,
// tests/short-screens.spec.ts): the two tabs where they are made and given, a case as who may only read it or
// only resolve it sees it, and the bell of an administrator with an alert. In a space of the test alone: the
// first one, which is of every test, has only the two roles of every space.

/** A team with roles of its own, each with the longest name there may be, and who has them. */
export interface RolesShowcase {
  space: TestSpace;
  /** The cases, with everything a case may have. */
  cases: Showcase;
  admin: TestUser;
  /** May only see the cases. */
  reader: TestUser;
  /** May see them and resolve them. */
  closer: TestUser;
  /** The names of their roles. The one of `reader` has a word longer than a phone is wide. */
  roles: { reader: string; closer: string };
}

/** The longest name a role takes. */
const longest = (text: string): string => text.padEnd(60, 'm');

export async function makeRolesShowcase(
  uid: string,
  newSpace: () => Promise<TestSpace>,
  newUser: (role?: RoleChoice, space?: TestSpace) => Promise<TestUser>,
): Promise<RolesShowcase> {
  const space = await newSpace();
  const roles = { reader: longest(`Consulta${uid}`), closer: longest(`Supervisión de la región norte y la costa ${uid} `) };
  const [reading, closing] = [await space.api.createRole(roles.reader, ['casos.ver']), await space.api.createRole(roles.closer, ['casos.ver', 'casos.cerrar', 'dashboard.ver', 'exportar'])];
  // Nobody has this one: it can be deleted.
  await space.api.createRole('Sin nadie', ['usuarios.gestionar', 'config.sla', 'config.ia']);
  const [admin, reader, closer] = [await newUser('ADMIN', space), await newUser(reading, space), await newUser(closing, space)];
  return { space, cases: await makeShowcase(space.api, uid), admin, reader, closer, roles };
}

/** What to look at: the part of the screen, or all of it without one, and how it is opened and closed when it places itself as it opens. */
export interface Look {
  parts?: string[];
  open?: () => Promise<void>;
  close?: () => Promise<void>;
}

/**
 * Goes through those screens, each person in a browser of their own that `browse` opens. `look` is called at
 * each one, with its name for a failure. It leaves the roles as they were.
 */
export async function walkRoles(showcase: RolesShowcase, browse: (user: TestUser) => Promise<Page>, look: (page: Page, screen: string, how?: Look) => Promise<void>): Promise<void> {
  const { cases, admin, reader, closer, roles } = showcase;
  const page = await browse(admin);
  const panel = page.getByRole('tabpanel');
  await page.goto('/configuracion');

  await openSettingsTab(page, { name: 'Roles', ready: () => panel.getByText(roles.reader, { exact: true }) });
  await look(page, 'la pestaña Roles con roles del equipo');
  await panel.getByRole('button', { name: `Editar ${roles.closer}` }).click();
  await expect(panel.getByText(/^Está marcado porque «/)).toBeVisible();
  await look(page, 'la pestaña Roles con un rol por cambiar');
  await panel.getByRole('button', { name: 'Nuevo rol' }).click();
  await panel.getByRole('button', { name: 'Crear rol' }).click();
  await expect(panel.locator('#role-name-error')).toBeVisible();
  await expect(panel.locator('#role-permissions-error')).toBeVisible();
  await look(page, 'el rol nuevo con campos que faltan');
  const source = panel.getByRole('combobox', { name: 'Copiar los permisos de otro rol (opcional)' });
  await look(page, 'la lista de roles para copiar', selectOf(source));
  await chooseOption(source, 'Administrador');
  await expect(panel.locator('#role-permissions-error')).toHaveCount(0);
  await look(page, 'el rol nuevo con los permisos copiados');

  await openSettingsTab(page, { name: 'Usuarios', ready: () => panel.getByRole('row').filter({ hasText: reader.username }) });
  await look(page, 'la pestaña Usuarios con roles del equipo');
  await look(page, 'la lista de roles de un usuario', selectOf(panel.getByRole('combobox', { name: `Rol de ${reader.name}`, exact: true })));

  // Who made the space went in to it without being in it: an alert for its administrator.
  const bell = await openBell(page);
  await expect(bell.getByRole('list', { name: 'Alertas nuevas' })).toBeVisible();
  await look(page, 'los avisos con una alerta nueva', { parts: ['[role=dialog]'] });
  await bell.getByRole('button', { name: 'Marcar como leídas' }).click();
  await bell.getByText(/^Ya leídas \(\d+\)$/).click();
  await settled(page);
  await look(page, 'los avisos con las alertas ya leídas', { parts: ['[role=dialog]'] });

  for (const [user, what] of [[reader, 'quien solo ve los casos'], [closer, 'quien solo los resuelve']] as const) {
    const theirs = await browse(user);
    await openList(theirs, cases);
    await look(theirs, `la lista de casos de ${what}`);
    const opened = await openFullCase(theirs, cases);
    await expect(opened.getByRole('img', { name: PNG.name })).toBeVisible();
    await expect(opened.getByRole('region', { name: 'Datos del caso' }).getByRole('textbox')).toHaveCount(0);
    await look(theirs, `el panel del caso de ${what}`, { parts: ['[role=dialog]'] });
    await openBoard(theirs, cases);
    await look(theirs, `el tablero de ${what}`);
  }
}

/** The list of a select, which places itself as it opens. */
const selectOf = (combobox: Locator): Look => ({ open: () => openSelect(combobox), close: () => closeSelect(combobox) });
