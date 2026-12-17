import { FIRST_SPACE } from '../../support/accounts';
import { answer, consoleLink, spaceRow, userRow } from '../../support/console';
import { ADMIN_PASSWORD, ADMIN_USERNAME, STACK_ENV, STACK_ENV_FILE } from '../../support/env';
import { expect, test } from '../../support/fixtures';
import { openImportPage, stage, v1Entries } from '../../support/imports';
import { SCREENS, expectLayout } from '../../support/layout';
import { settled, trackApi } from '../../support/screens';
import { SHORT_SCREENS, expectShortMenu } from '../../support/short-menu';
import { expectSingleSpace } from '../../support/single-space';
import { toast } from '../../support/ui';
import { zipOf } from '../../support/zip';

// The suite "fresh", what a new installation shows of its only space: nothing (docs/multi-tenant.md,
// Q16), but the way of its superadmin to the console. The same is looked at in an updated one, in the
// suite "upgrade". Nothing it asks for changes the installation: it is refused, or discarded.

/** The two users of a new installation: the superadmin, who is a member of the space, and an agent. */
const PEOPLE = [
  { who: 'el superadmin', username: ADMIN_USERNAME.trim().toLowerCase(), password: ADMIN_PASSWORD, name: STACK_ENV.ADMIN_NAME ?? 'Administrador', administrator: true, superadmin: true },
  { who: 'un agente', username: (STACK_ENV.MCP_USERNAME || 'claude').trim().toLowerCase(), password: STACK_ENV.MCP_PASSWORD ?? '', name: STACK_ENV.MCP_NAME || 'Claude', administrator: false, superadmin: false },
];
const [SUPERADMIN, ASSISTANT] = PEOPLE;

test.describe('con un solo espacio', () => {
  // One after another: every test of this suite logs in as one of the same two users, and the API refuses
  // with a 429 the sixth login of a username that comes while five are still being checked.
  test.describe.configure({ mode: 'default' });
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const { who, ...person } of PEOPLE) {
    test(`${who} tiene las direcciones, los textos y las paradas del tabulador de la v1`, async ({ page }) => {
      expect(person.password, 'la contraseña del usuario: levanta la pila con npm run stack:up -- --mcp').not.toBe('');
      await expectSingleSpace(page, person);
    });

    for (const size of SHORT_SCREENS) {
      test(`${who}, a ${size.width} × ${size.height}, tiene las cuatro pantallas en "Menú"`, async ({ pageAs }) => {
        await expectShortMenu(await pageAs(person, { viewport: size, reducedMotion: 'reduce' }), size, person.superadmin);
      });
    }
  }

  // The icon of the console is one more in the header of a phone, which had none to spare.
  test('la cabecera de un teléfono le cabe al superadmin con la consola', async ({ pageAs }) => {
    const page = await pageAs(SUPERADMIN, { reducedMotion: 'reduce' });
    await trackApi(page);
    for (const size of SCREENS) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.goto('/casos');
      await expect(page.getByText('Todavía no hay casos.')).toBeVisible();
      await settled(page);
      await expectLayout(page, 'la lista de casos del superadmin', size);
    }
  });

  test('el superadmin entra a la consola desde su menú: tiene el espacio y el asistente del .env, y vuelve a los casos', async ({ pageAs }) => {
    const page = await pageAs(SUPERADMIN);
    await page.goto('/casos');
    await page.getByRole('link', { name: 'Consola' }).click();
    await expect(page).toHaveURL('/consola/espacios');
    const space = spaceRow(page, FIRST_SPACE);
    await expect(space).toContainText('Predeterminado');
    await expect(space).toContainText('2 miembros · 0 casos');
    await expect(page.getByText('Desde el segundo espacio, la dirección de cada pantalla dice en cuál estás.')).toBeVisible();
    // The default one is not to be closed nor deleted, and says why.
    await space.getByRole('button', { name: `Eliminar ${FIRST_SPACE.name}` }).press('Enter');
    await expect(toast(page, 'Es el espacio predeterminado: antes haz predeterminado a otro.')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await consoleLink(page, 'Asistentes').click();
    const assistant = spaceRow(page, FIRST_SPACE);
    await expect(assistant).toContainText(`Usuario ${ASSISTANT.username}`);
    await expect(assistant).toContainText('Es el del archivo .env de la instalación (MCP_USERNAME y MCP_PASSWORD)');
    await expect(assistant.getByRole('button')).toHaveCount(0);

    await page.getByRole('link', { name: 'Volver a los casos' }).click();
    await expect(page).toHaveURL('/casos');
    await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();
  });

  test('un servidor MCP configurado como en la v1, con el .env de la instalación, trabaja sin que nadie nombre un espacio', async ({ mcp }) => {
    const server = await mcp({ SUPPORT_ENV_FILE: STACK_ENV_FILE });
    const catalogs = await server.call('listar_catalogos');
    expect(catalogs).toMatchObject({ isError: false, text: expect.stringContaining('"empresas": []') });
    expect((await server.call('buscar_casos')).json()).toEqual({ total: 0, casos: [] });
    const missing = await server.call('ver_caso', { caso: 'SOP-00001' });
    expect(missing.isError).toBe(true);
    for (const { text } of [catalogs, missing]) expect(text).not.toMatch(/espacio/i);
  });

  test('antes de importar otra instalación, la consola dice lo que cambia con el segundo espacio, y descartarla no deja nada', async ({ pageAs }) => {
    const page = await pageAs(SUPERADMIN);
    await openImportPage(page);
    await page.locator('input[type=file]').setInputFiles({ name: 'respaldo.zip', mimeType: 'application/zip', buffer: zipOf(v1Entries()) });
    await expect(stage(page, 'Lo que trae el archivo')).toBeVisible();
    await expect(page.locator('app-import-preview')).toContainText('Será el segundo espacio de la instalación');
    await page.getByRole('button', { name: 'Descartar' }).click();
    await answer(page, '¿Descartar esta importación?', 'Descartar');
    await expect(page.getByRole('heading', { name: 'Subir un archivo' })).toBeVisible();
    await page.getByRole('link', { name: 'Espacios' }).first().click();
    await expect(page.getByText('Desde el segundo espacio, la dirección de cada pantalla dice en cuál estás.')).toBeVisible();
  });

  // The only suite that knows how many superadmins there are.
  test('el único superadmin no puede dejar de serlo', async ({ pageAs }) => {
    const page = await pageAs(SUPERADMIN);
    await page.goto('/consola/usuarios');
    await userRow(page, SUPERADMIN).getByRole('switch', { name: `Superadmin: ${SUPERADMIN.name}` }).press('Space');
    await answer(page, '¿Dejar de ser superadmin?', 'Quitar superadmin');
    await expect(toast(page, 'Debe quedar al menos un superadministrador que pueda iniciar sesión.')).toBeVisible();
    await expect(userRow(page, SUPERADMIN).getByRole('switch')).toBeChecked();
  });
});
