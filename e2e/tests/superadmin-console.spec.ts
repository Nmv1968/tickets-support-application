import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { FIRST_SPACE } from '../support/accounts';
import { Api, login, loginStatus } from '../support/api';
import type { TestUser } from '../support/api';
import { answer, consoleLink, findUser, openConsole, spaceRow } from '../support/console';
import { auditRows, tablesWithRowsOf } from '../support/database-rules';
import { expect, test } from '../support/fixtures';
import { openLive } from '../support/live';
import { PNG } from '../support/screens';
import { enterSpace, selectorTitle, spaceEntry, spaceStrip } from '../support/spaces';
import { queryJson, spaceFiles, sqlInt, sqlText } from '../support/stack';
import { announced, chooseOption, toast } from '../support/ui';

// The console of the superadmins (docs/multi-tenant.md, phase 3), from its screens: the life of a space,
// the users of the installation, and the assistant of each space. Each test works with a superadmin of its
// own, whose rows of the audit are only of that test. What the API checks at each step, and how a space is
// deleted, is in its own tests (api/src/admin and the *.db-spec.ts). That the last superadmin stays, and
// what the assistant of the .env shows, are in the suite "fresh", which knows who there is.

/** The login screen, filled in by the person. */
async function logIn(page: Page, user: Pick<TestUser, 'username' | 'password'>): Promise<void> {
  await page.getByLabel('Usuario').fill(user.username);
  await page.getByLabel('Contraseña', { exact: true }).fill(user.password);
  await page.getByRole('button', { name: 'Ingresar', exact: true }).click();
}

const CHANGE_PASSWORD = '/cambiar-contrasena';

/** What a superadmin did, but log in and go in to a space: each row as its action, its space and whether it was as the superadmin. */
async function doneBy(user: { username: string }): Promise<[string, number | null][]> {
  const rows = await auditRows(`"actorUsername" = ${sqlText(user.username)} AND "action" NOT LIKE 'auth.%'`);
  return rows.map(({ action, spaceId }) => [action, spaceId]);
}

/** Neither of these passwords is anywhere in the audit. */
async function expectNotAudited(...passwords: string[]): Promise<void> {
  expect(await auditRows(passwords.map((password) => `position(${sqlText(password)} in "AuditLog"::text) > 0`).join(' OR '))).toEqual([]);
}

test.describe('los espacios', () => {
  test('se crea uno con el identificador que se propone, y no con uno que ya existe; se entra a él, y se vuelve', async ({ uid, newSpace, newSuperadmin, pageAs }) => {
    const root = await newSuperadmin();
    const page = await pageAs(root);
    const named: string[] = [];
    page.on('request', (request) => {
      if ('x-space' in request.headers()) named.push(request.url());
    });
    await page.goto('/consola');
    await expect(page).toHaveURL('/consola/espacios');
    await expect(page).toHaveTitle('Espacios · Consola · Soporte');
    await expect(spaceRow(page, FIRST_SPACE)).toBeVisible();

    const [name, slug] = [`Equipo Ñandú ${uid}`, `equipo-nandu-${uid}`];
    const create = page.getByRole('button', { name: 'Crear', exact: true });
    const identifier = page.getByLabel('Identificador');
    await page.getByLabel('Nombre del espacio', { exact: true }).fill(name);
    await expect(identifier).toHaveValue(slug);
    await expect(page.locator('[data-address]')).toHaveText(`/o/${slug}`);

    // Made elsewhere since the list was read: it is the API that says so.
    const other = await newSpace();
    await identifier.fill(other.slug);
    await create.click();
    await expect(toast(page, 'Ya existe un espacio con ese identificador.')).toBeVisible();
    // Read again, the list has it, and the field says it before anything is sent.
    await expect(spaceRow(page, other)).toBeVisible();
    await expect(page.locator('#space-slug-error')).toContainText('Ya existe un espacio con ese identificador.');

    await identifier.fill(slug);
    await create.click();
    await expect(toast(page, `Espacio «${name}» creado`)).toBeVisible();
    const row = spaceRow(page, { slug });
    await expect(row).toContainText(`${slug} · 0 miembros · 0 casos`);
    await expect(page.getByLabel('Nombre del espacio', { exact: true })).toHaveValue('');

    const renamed = `Equipo Sur ${uid}`;
    await row.getByLabel(`Nombre del espacio ${name}`).fill(renamed);
    await page.keyboard.press('Tab');
    await expect(toast(page, 'Nombre actualizado')).toBeVisible();
    await expect(row.getByLabel(`Nombre del espacio ${renamed}`)).toHaveValue(renamed);
    // The console is of no space, and no request of it names one.
    expect(named).toEqual([]);

    await row.getByRole('button', { name: `Entrar a ${renamed}` }).click();
    await expect(page).toHaveURL(`/o/${slug}/casos`);
    await expect(page.getByText('Todavía no hay casos.')).toBeVisible();
    await expect(spaceStrip(page)).toContainText(`Estás en ${renamed} como superadmin`);
    await spaceStrip(page).getByRole('link', { name: 'Ir a la consola' }).click();
    await expect(page).toHaveURL('/consola/espacios');

    // Each one for the installation, and a copy for the space.
    const { id } = (await auditRows(`"action" = 'space.created' AND "spaceSlug" = ${sqlText(slug)}`)).map(({ spaceId }) => ({ id: spaceId }))[0];
    expect(await doneBy(root)).toEqual([
      ['space.created', null],
      ['space.created', id],
      ['space.renamed', null],
      ['space.renamed', id],
    ]);
  });

  test('suspender uno lo cierra a sus miembros y a su flujo en vivo, y reactivarlo lo abre como estaba', async ({ api, uid, newUser, newSpace, newSuperadmin, pageAs }) => {
    const space = await newSpace();
    const member = await newUser();
    await api.addMember(space, member);
    await api.removeMember(FIRST_SPACE, member);
    const company = await space.api.createCompany(`Ferretería Demo ${uid}`);
    const ticket = await space.api.createTicket({ companyId: company.id, description: `Caso que sigue ahí ${uid}` });

    const ofTheMember = await pageAs(member);
    await ofTheMember.goto('/');
    await expect(ofTheMember).toHaveURL(`/o/${space.slug}/casos`);
    await expect(ofTheMember.getByText('En vivo', { exact: true })).toBeVisible();
    const live = await openLive((await login(member.username, member.password)).token);

    try {
      const root = await newSuperadmin();
      const page = await pageAs(root);
      await openConsole(page, 'Espacios');
      const row = spaceRow(page, space);
      await expect(row).toContainText('1 miembro · 1 caso');
      await row.getByRole('button', { name: `Suspender ${space.name}` }).click();
      await expect(page.getByRole('alertdialog')).toContainText('1 miembro no podrá entrar hasta que lo reactives, incluido su asistente si tiene uno. No se borra nada.');
      await answer(page, `¿Suspender el espacio «${space.name}»?`, 'Suspender');
      await expect(toast(page, 'Espacio suspendido')).toBeVisible();
      await expect(row.getByText('Suspendido')).toBeVisible();

      // Nobody touches the page of the member: its only space is closed, and the login says nothing of it.
      await expect(ofTheMember).toHaveURL('/login', { timeout: 20_000 });
      await expect.poll(live.ended, { message: 'el flujo en vivo del miembro' }).toBe(true);
      expect(await loginStatus(member.username, member.password)).toBe(401);

      await row.getByRole('button', { name: `Reactivar ${space.name}` }).click();
      await expect(toast(page, 'Espacio reactivado')).toBeVisible();
      await expect(row.getByText('Suspendido')).toHaveCount(0);
      const back = await Api.loggedIn(member);
      expect((await back.ticket(ticket.id)).code).toBe(ticket.code);
      await back.dispose();
      expect(await doneBy(root)).toEqual(['space.suspended', 'space.reactivated'].flatMap((action) => [[action, null], [action, space.id]]));
    } finally {
      live.close();
    }
  });

  test('eliminar uno borra lo que tenía y sus archivos, y deja sus usuarios, su auditoría y los demás espacios', async ({ api, uid, newUser, newSpace, newSuperadmin, pageAs }) => {
    test.slow();
    const [space, untouched] = [await newSpace(), await newSpace()];
    const member = await newUser();
    for (const item of [space, untouched]) {
      await api.addMember(item, member);
      const company = await item.api.createCompany(`Imprenta Demo ${uid}`);
      const ticket = await item.api.createTicket({ companyId: company.id, description: `Caso con todo ${uid}` });
      await item.api.createTicket({ companyId: company.id, description: `Otro caso ${uid}` });
      await item.api.addNote(ticket.id, 'Nota del caso');
      await item.api.attach(ticket.id, [PNG]);
    }
    const filesOf = (id: number): Promise<string[]> => queryJson(`SELECT coalesce(json_agg("storedName"), '[]') FROM "Attachment" WHERE "spaceId" = ${sqlInt(id)}`);
    const [files, others] = [await filesOf(space.id), await filesOf(untouched.id)];
    const each = (names: string[], size: number | null) => Object.fromEntries(names.map((name) => [name, size]));
    expect([files.length, await spaceFiles(space.id, files)]).toEqual([1, each(files, PNG.buffer.length)]);

    const ofTheMember = await pageAs(member, { space: space.slug });
    await ofTheMember.goto(`/o/${space.slug}/casos`);
    await expect(ofTheMember.getByText('En vivo', { exact: true })).toBeVisible();

    const root = await newSuperadmin();
    const page = await pageAs(root);
    await openConsole(page, 'Espacios');
    const row = spaceRow(page, space);
    await row.getByRole('button', { name: `Eliminar ${space.name}` }).click();
    const dialog = page.getByRole('dialog', { name: `¿Eliminar el espacio «${space.name}»?` });
    // What is lost, counted, and what is not.
    await expect(dialog.getByRole('listitem')).toHaveText([
      '2 casos, con sus observaciones, su historial y sus archivos adjuntos',
      'Sus empresas, responsables, tipos de soporte y módulos',
      'Su configuración: SLA, recordatorios, IA y logo',
      'El acceso de su único miembro',
    ]);
    await expect(dialog).toContainText('Los usuarios no se borran.');
    const typed = dialog.getByLabel('Escribe el nombre del espacio para confirmar');
    await expect(typed).toBeFocused();
    await typed.fill(untouched.name);
    await dialog.getByRole('button', { name: 'Eliminar espacio' }).click();
    await expect(dialog.locator('#delete-space-error')).toContainText(`No es el nombre del espacio. Escribe «${space.name}».`);
    await typed.fill(space.name);
    await dialog.getByRole('button', { name: 'Eliminar espacio' }).click();
    await expect(dialog).toBeHidden();
    await expect(toast(page, `El espacio «${space.name}» se está eliminando`)).toBeVisible();
    // The list says so by itself when it is gone.
    await expect(toast(page, `Se eliminó el espacio «${space.name}»`)).toBeVisible({ timeout: 60_000 });
    await expect(row).toHaveCount(0);

    // The member was taken out of it as it closed, and goes on in their other spaces.
    await expect(ofTheMember).toHaveURL('/espacios', { timeout: 20_000 });
    await expect(selectorTitle(ofTheMember)).toBeVisible();
    await expect(spaceEntry(ofTheMember, untouched)).toBeVisible();
    await expect(spaceEntry(ofTheMember, space)).toHaveCount(0);
    await enterSpace(ofTheMember, untouched);
    await expect(ofTheMember.getByText(`Caso con todo ${uid}`)).toBeVisible();

    expect(await tablesWithRowsOf(space.id)).toEqual(['AuditLog']);
    // Last of all, its folder.
    await expect.poll(() => spaceFiles(space.id, files)).toEqual(each(files, null));
    expect(await spaceFiles(untouched.id, others)).toEqual(each(others, PNG.buffer.length));
    expect(await untouched.api.searchTickets(uid)).toHaveLength(2);

    const rows = await auditRows(`"targetType" = 'space' AND "targetId" = ${sqlText(sqlInt(space.id))} AND "action" <> 'space.created'`);
    const was = { slug: space.slug, name: space.name };
    expect(rows.map(({ action, actorUsername, spaceId, details }) => ({ action, actorUsername, spaceId, details }))).toEqual([
      { action: 'space.deleted', actorUsername: root.username, spaceId: null, details: { ...was, members: 1, cases: 2 } },
      { action: 'space.deleted', actorUsername: root.username, spaceId: space.id, details: { ...was, members: 1, cases: 2 } },
      { action: 'space.purged', actorUsername: 'system', spaceId: null, details: was },
    ]);
    // What was done in it is still told, with the space it was in.
    const kept = await auditRows(`"spaceId" = ${sqlInt(space.id)} AND "spaceSlug" = ${sqlText(space.slug)}`);
    expect(kept.map(({ action }) => action)).toEqual(expect.arrayContaining(['space.created', 'memberships.added', 'catalog.company.created', 'space.deleted']));

    // Its identifier is free, and the space that takes it is a new one.
    const again = await api.createSpace(was);
    expect(again.id).toBeGreaterThan(space.id);
    const inIt = await Api.loggedIn(root, again.slug);
    expect(await inIt.searchTickets(uid)).toEqual([]);
    await inIt.dispose();
  });

  test('el predeterminado no se suspende ni se elimina hasta que lo sea otro', async ({ api, newSpace, newSuperadmin, pageAs }) => {
    const space = await newSpace();
    const root = await newSuperadmin();
    const page = await pageAs(root);
    const asRoot = await Api.loggedIn(root);
    const suspend = spaceRow(page, space).getByRole('button', { name: `Suspender ${space.name}` });
    try {
      await openConsole(page, 'Espacios');
      await spaceRow(page, space).getByRole('button', { name: `Hacer predeterminado a ${space.name}` }).click();
      await expect(toast(page, `«${space.name}» es ahora el espacio predeterminado`)).toBeVisible();
      await expect(spaceRow(page, space).getByText('Predeterminado', { exact: true })).toBeVisible();
      await expect(spaceRow(page, FIRST_SPACE).getByText('Predeterminado', { exact: true })).toHaveCount(0);
      await expect(suspend).toHaveAttribute('aria-disabled', 'true');
      await expect(suspend).toHaveAccessibleDescription('Es el espacio predeterminado: antes haz predeterminado a otro.');
      // Nor by a request that does not come from this screen.
      const first = 'Elige antes otro espacio como predeterminado.';
      expect(await asRoot.attempt('PATCH', `/api/admin/spaces/${space.id}`, { status: 'SUSPENDED' })).toEqual({ status: 409, message: `No se puede suspender el espacio predeterminado. ${first}` });
      expect(await asRoot.attempt('DELETE', `/api/admin/spaces/${space.id}`, { name: space.name })).toEqual({ status: 409, message: `No se puede eliminar el espacio predeterminado. ${first}` });
    } finally {
      // The one of the rest of the tests, as it was.
      await api.send('PUT', '/api/admin/default-space', { spaceId: FIRST_SPACE.id });
      await asRoot.dispose();
    }
    await page.reload();
    await expect(spaceRow(page, FIRST_SPACE).getByText('Predeterminado', { exact: true })).toBeVisible();
    await expect(suspend).not.toHaveAttribute('aria-disabled', 'true');
  });
});

test.describe('quién llega a la consola', () => {
  test('el superadmin, desde el selector, el menú de su cuenta y el aviso del espacio', async ({ newSuperadmin, pageAs }) => {
    const page = await pageAs(await newSuperadmin());
    await page.goto('/');
    await expect(page).toHaveURL('/espacios');
    await page.getByRole('link', { name: 'Consola de superadmin' }).click();
    await expect(page).toHaveURL('/consola/espacios');
    // What had the focus is gone with its page: it starts at the content.
    await expect(page.locator('#contenido')).toBeFocused();

    await page.getByRole('link', { name: 'Elegir un espacio' }).click();
    await enterSpace(page, FIRST_SPACE);
    await page.getByRole('complementary').getByRole('link', { name: 'Consola', exact: true }).click();
    await expect(page).toHaveURL('/consola/espacios');
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();
    await spaceStrip(page).getByRole('link', { name: 'Ir a la consola' }).click();
    await expect(page).toHaveURL('/consola/espacios');
    await consoleLink(page, 'Usuarios').click();
    await expect(page).toHaveURL('/consola/usuarios');
    await expect(page).toHaveTitle('Usuarios · Consola · Soporte');
    await consoleLink(page, 'Asistentes').click();
    await expect(page).toHaveTitle('Asistentes · Consola · Soporte');
    // Each screen is an address: a reload stays in it.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Asistentes MCP' })).toBeVisible();
  });

  // The default space is never deleted, so no installation gets to have none: only its answer says it.
  test('también sin ningún espacio: el selector lo dice y lleva a ella', async ({ newSuperadmin, pageAs }) => {
    const page = await pageAs(await newSuperadmin());
    await page.route('**/api/auth/spaces', (route) => route.fulfill({ json: [] }));
    await page.goto('/espacios');
    await expect(page.getByText('Todavía no hay espacios. Crea el primero en la consola.')).toBeVisible();
    await page.getByRole('link', { name: 'Consola de superadmin' }).click();
    await expect(page).toHaveURL('/consola/espacios');
  });

  test('nadie más: ni su menú la nombra, ni su dirección la abre, ni el API responde', async ({ api, request, newUser, newSpace, pageAs }) => {
    const space = await newSpace();
    const admin = await newUser('ADMIN');
    await api.addMember(space, admin, 'ADMIN');
    const page = await pageAs(admin);
    await page.goto('/espacios');
    await expect(spaceEntry(page, space)).toBeVisible();
    await expect(page.getByRole('link', { name: /consola/i })).toHaveCount(0);
    await enterSpace(page, space);
    await expect(page.getByRole('link', { name: /consola/i })).toHaveCount(0);
    for (const path of ['/consola', '/consola/espacios', '/consola/usuarios', '/consola/asistentes']) {
      await page.goto(path);
      // To where they work: the list of spaces, or the one they were last in.
      await expect(page).toHaveURL(/\/(espacios|o\/[^/]+\/casos)$/);
    }

    const routes: [method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, data?: object][] = [
      ['GET', '/api/admin/spaces'],
      ['POST', '/api/admin/spaces', { slug: 'equipo-propio', name: 'Equipo Propio' }],
      ['PATCH', `/api/admin/spaces/${space.id}`, { name: 'Otro Nombre' }],
      ['DELETE', `/api/admin/spaces/${space.id}`, { name: space.name }],
      ['PUT', '/api/admin/default-space', { spaceId: space.id }],
      ['GET', `/api/admin/spaces/${space.id}/roles`],
      ['PUT', `/api/admin/spaces/${space.id}/members/${admin.id}`, { roleId: 1 }],
      ['DELETE', `/api/admin/spaces/${space.id}/members/${admin.id}`],
      ['GET', '/api/admin/users'],
      ['POST', '/api/admin/users', { username: 'otra.persona', name: 'Otra Persona', password: 'clave-temporal' }],
      ['PATCH', `/api/admin/users/${admin.id}`, { superadmin: true }],
      ['POST', `/api/admin/users/${admin.id}/password`, { password: 'clave-temporal' }],
      ['GET', '/api/admin/assistants'],
      ['POST', `/api/admin/spaces/${space.id}/assistant`],
      ['POST', `/api/admin/spaces/${space.id}/assistant/password`],
      ['DELETE', `/api/admin/spaces/${space.id}/assistant`],
    ];
    const inSpace = await Api.loggedIn(admin, space.slug);
    try {
      for (const [method, path, data] of routes) {
        expect(await inSpace.attempt(method, path, data), `${method} ${path}`).toEqual({ status: 403, message: 'Solo un superadministrador puede hacer esto.' });
        expect((await request.fetch(path, { method, data })).status(), `${method} ${path} sin sesión`).toBe(401);
      }
    } finally {
      await inSpace.dispose();
    }
  });
});

test.describe('los usuarios', () => {
  test.describe('desde la pantalla de ingreso', () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    test('quien entra con la contraseña que le dieron la cambia antes de hacer otra cosa', async ({ page, uid, newSpace, newSuperadmin, pageAs }) => {
      test.slow();
      const space = await newSpace();
      const root = await newSuperadmin();
      const person = { username: `e2e.${uid}.nueva`, password: `temporal-${uid}` };

      const ofRoot = await pageAs(root);
      await openConsole(ofRoot, 'Usuarios');
      await ofRoot.getByRole('button', { name: 'Nuevo usuario' }).click();
      const dialog = ofRoot.getByRole('dialog', { name: 'Nuevo usuario' });
      await expect(dialog.getByLabel('Nombre')).toBeFocused();
      await dialog.getByLabel('Nombre').fill(`Persona Nueva ${uid}`);
      await dialog.getByLabel('Usuario', { exact: true }).fill(person.username);
      await dialog.getByLabel(/^Contraseña temporal/).fill(person.password);
      await expect(dialog.getByText('Sin un espacio no podrá ingresar.')).toBeVisible();
      await chooseOption(dialog.getByRole('combobox', { name: 'Espacio', exact: true }), space.name, space.name);
      await chooseOption(dialog.getByRole('combobox', { name: 'Rol en ese espacio' }), 'Administrador');
      await dialog.getByRole('button', { name: 'Crear usuario' }).click();
      await expect(toast(ofRoot, 'Usuario creado')).toBeVisible();
      const row = await findUser(ofRoot, person);
      await expect(row).toContainText('Debe cambiar su contraseña');
      await expect(row.locator('[data-spaces]')).toHaveText(`${space.name} (Administrador)`);

      // The person, on their way to a screen of their space.
      await page.goto('/tablero');
      await expect(page).toHaveURL('/login');
      await logIn(page, person);
      await expect(page).toHaveURL(CHANGE_PASSWORD);
      await expect(page).toHaveTitle('Cambia tu contraseña · Soporte');
      await expect(page.getByRole('heading', { name: 'Cambia tu contraseña' })).toBeVisible();
      await expect(page.getByLabel('Contraseña que te dieron')).toBeFocused();
      // Neither a reload nor another address gets past it, and the API answers nothing else.
      await page.reload();
      await expect(page).toHaveURL(CHANGE_PASSWORD);
      for (const path of [`/o/${space.slug}/casos`, '/espacios', '/consola', '/']) {
        await page.goto(path);
        await expect(page).toHaveURL(CHANGE_PASSWORD);
      }
      const asPerson = await Api.loggedIn(person);
      for (const [method, path] of [['GET', '/api/tickets'], ['GET', '/api/auth/spaces'], ['POST', '/api/companies'], ['GET', '/api/events']] as const) {
        expect(await asPerson.attempt(method, path), `${method} ${path}`).toEqual({ status: 403, message: 'Cambia tu contraseña para continuar.' });
      }
      expect(await asPerson.get('/api/auth/me')).toMatchObject({ username: person.username, mustChangePassword: true });
      await asPerson.dispose();

      await page.goto('/tablero');
      await expect(page).toHaveURL(CHANGE_PASSWORD);
      const submit = page.getByRole('button', { name: 'Cambiar contraseña' });
      await submit.click();
      await expect(page.getByText('Escribe la contraseña con la que entraste.')).toBeVisible();
      const own = `propia-${uid}`;
      await page.getByLabel('Contraseña que te dieron').fill(person.password);
      await page.getByLabel(/^Contraseña nueva/).fill(person.password);
      await page.getByLabel('Repite la contraseña nueva').fill(person.password);
      await submit.click();
      await expect(page.getByRole('main').getByText('La contraseña nueva debe ser distinta de la que te dieron.')).toBeVisible();
      await expect(announced(page, 'assertive')).toContainText('La contraseña nueva debe ser distinta de la que te dieron.');
      await page.getByLabel(/^Contraseña nueva/).fill(own);
      await page.getByLabel('Repite la contraseña nueva').fill(own);
      await submit.click();
      // On to the screen they were going to, in their only space, and no longer here.
      await expect(page).toHaveURL(`/o/${space.slug}/tablero`);
      await expect(page.getByRole('heading', { level: 1, name: 'Tablero' })).toBeVisible();
      await page.goto(CHANGE_PASSWORD);
      await expect(page).toHaveURL(`/o/${space.slug}/casos`);

      expect(await loginStatus(person.username, person.password)).toBe(401);
      expect((await login(person.username, own)).user).toMatchObject({ mustChangePassword: false, role: 'ADMIN' });
      await ofRoot.reload();
      await expect((await findUser(ofRoot, person)).getByText('Debe cambiar su contraseña')).toHaveCount(0);
      expect(await doneBy(root)).toEqual([
        ['user.created', null],
        ['memberships.added', space.id],
      ]);
      await expectNotAudited(person.password, own);
    });
  });

  test('restablecer una contraseña cierra las sesiones de la persona, y desactivarla la deja fuera de todos los espacios', async ({ uid, newUser, newSuperadmin, pageAs }) => {
    const user = await newUser();
    const ofTheUser = await pageAs(user);
    await ofTheUser.goto('/casos');
    await expect(ofTheUser.getByText('En vivo', { exact: true })).toBeVisible();

    const root = await newSuperadmin();
    const page = await pageAs(root);
    await openConsole(page, 'Usuarios');
    const row = await findUser(page, user);
    await row.getByRole('button', { name: `Restablecer contraseña de ${user.name}` }).click();
    const dialog = page.getByRole('dialog', { name: `Restablecer la contraseña de ${user.name}` });
    await expect(dialog).toContainText('al ingresar con ella tendrá que cambiarla por una suya antes de hacer otra cosa.');
    const temporary = `temporal-${uid}`;
    await dialog.getByLabel(/^Contraseña temporal/).fill(temporary);
    await dialog.getByRole('button', { name: 'Restablecer contraseña' }).click();
    await expect(toast(page, `Contraseña de ${user.name} restablecida`)).toBeVisible();
    await expect(row).toContainText('Debe cambiar su contraseña');
    await expect(ofTheUser).toHaveURL('/login', { timeout: 20_000 });
    expect(await loginStatus(user.username, user.password)).toBe(401);
    expect((await login(user.username, temporary)).user.mustChangePassword).toBe(true);

    await row.getByRole('button', { name: `Desactivar a ${user.name}` }).click();
    await expect(page.getByRole('alertdialog')).toContainText(`No podrá ingresar a su espacio, ${FIRST_SPACE.name}, hasta que lo actives de nuevo`);
    await answer(page, `¿Desactivar a ${user.name}?`, 'Desactivar');
    await expect(toast(page, 'Usuario desactivado')).toBeVisible();
    await expect(row.getByText('Inactivo')).toBeVisible();
    expect(await loginStatus(user.username, temporary)).toBe(401);

    await row.getByRole('button', { name: `Activar a ${user.name}` }).click();
    await expect(toast(page, 'Usuario activado')).toBeVisible();
    expect(await loginStatus(user.username, temporary)).toBe(200);

    // The password of a member is told to the administrators of their space too.
    expect(await doneBy(root)).toEqual([
      ['user.password_reset', null],
      ['user.password_reset', FIRST_SPACE.id],
      ['user.deactivated', null],
      ['user.reactivated', null],
    ]);
    await expectNotAudited(temporary);
  });

  test('hacer superadmin a alguien le abre la consola, y quitárselo cierra su sesión', async ({ newUser, newSuperadmin, pageAs }) => {
    const user = await newUser();
    const ofTheUser = await pageAs(user);
    await ofTheUser.goto('/casos');
    await expect(ofTheUser.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();
    await expect(ofTheUser.getByRole('link', { name: 'Consola', exact: true })).toHaveCount(0);

    const root = await newSuperadmin();
    const page = await pageAs(root);
    await openConsole(page, 'Usuarios');
    const superadmin = (await findUser(page, user)).getByRole('switch', { name: `Superadmin: ${user.name}` });
    await superadmin.press('Space');
    // It changes when the API has, and not as it is pressed.
    await expect(page.getByRole('alertdialog')).toContainText('Podrá entrar a todos los espacios con todos los permisos, y usar esta consola');
    await answer(page, `¿Hacer superadmin a ${user.name}?`, 'Cancelar');
    await expect(superadmin).not.toBeChecked();
    await superadmin.press('Space');
    await answer(page, `¿Hacer superadmin a ${user.name}?`, 'Hacer superadmin');
    await expect(toast(page, `${user.name} ahora es superadmin`)).toBeVisible();
    await expect(superadmin).toBeChecked();

    await ofTheUser.reload();
    await ofTheUser.getByRole('complementary').getByRole('link', { name: 'Consola', exact: true }).click();
    await expect(ofTheUser).toHaveURL('/consola/espacios');
    await expect(spaceRow(ofTheUser, FIRST_SPACE)).toBeVisible();

    await superadmin.press('Space');
    await answer(page, `¿Quitar el superadmin a ${user.name}?`, 'Quitar superadmin');
    await expect(toast(page, `${user.name} ya no es superadmin`)).toBeVisible();
    // The console has no live stream: its next request says so.
    await consoleLink(ofTheUser, 'Usuarios').click();
    await expect(ofTheUser).toHaveURL('/login');
    const after = await login(user.username, user.password);
    expect(after.user).toMatchObject({ superadmin: false, role: 'AGENT', space: { id: FIRST_SPACE.id } });
    expect(await doneBy(root)).toEqual([
      ['superadmin.granted', null],
      ['superadmin.revoked', null],
    ]);
  });

  test('se agrega a alguien a un espacio, se le cambia el rol y se le quita, y lo ve al momento', async ({ newUser, newSpace, newSuperadmin, pageAs }) => {
    const space = await newSpace();
    const user = await newUser();
    const root = await newSuperadmin();
    const page = await pageAs(root);
    await openConsole(page, 'Usuarios');
    const row = await findUser(page, user);
    await row.getByRole('button', { name: `Espacios de ${user.name}` }).click();
    const dialog = page.getByRole('dialog', { name: `Espacios de ${user.name}` });
    const theirs = dialog.getByRole('list', { name: 'Sus espacios' }).getByRole('listitem');
    await expect(theirs).toHaveCount(1);

    await chooseOption(dialog.getByRole('combobox', { name: 'Agregar a un espacio' }), space.name, space.name);
    await dialog.getByRole('button', { name: 'Agregar' }).click();
    await expect(toast(page, `${user.name} está ahora en ${space.name}`)).toBeVisible();
    await expect(theirs).toHaveCount(2);
    await chooseOption(dialog.getByRole('combobox', { name: `Rol en ${space.name}` }), 'Administrador');
    await expect(toast(page, `Rol en ${space.name}: Administrador`)).toBeVisible();

    // Theirs to choose now, with the role it says.
    const ofTheUser = await pageAs(user);
    await ofTheUser.goto('/');
    await expect(spaceEntry(ofTheUser, space)).toContainText('Administrador');
    await enterSpace(ofTheUser, space);
    await expect(ofTheUser.getByText('En vivo', { exact: true })).toBeVisible();

    await dialog.getByRole('button', { name: `Quitar de ${space.name}` }).click();
    await expect(page.getByRole('alertdialog')).toContainText('Deja de ver sus casos. Sigue en los demás. Lo que registró ahí se conserva con su nombre.');
    await answer(page, `¿Quitar a ${user.name} del espacio «${space.name}»?`, 'Quitar');
    await expect(toast(page, `${user.name} ya no está en ${space.name}`)).toBeVisible();
    await expect(theirs).toHaveCount(1);
    await expect(ofTheUser).toHaveURL('/espacios', { timeout: 20_000 });
    await dialog.getByRole('button', { name: 'Listo' }).click();
    await expect(dialog).toBeHidden();
    await expect(row.locator('[data-spaces]')).toHaveText(`${FIRST_SPACE.name} (Agente)`);

    const rows = await auditRows(`"actorUsername" = ${sqlText(root.username)} AND "action" <> 'auth.login_succeeded'`);
    // The roles of the space were read without going in to it: no row says that they did.
    const changes = ['memberships.added', 'memberships.role_changed', 'memberships.removed'];
    expect(rows.map(({ action, spaceId, asSuperadmin }) => [action, spaceId, asSuperadmin])).toEqual(changes.map((action) => [action, space.id, true]));
  });
});

test('el asistente de un espacio se crea con una contraseña que se ve una vez, se le pone otra y se quita', async ({ uid, newSpace, newSuperadmin, pageAs }) => {
  test.slow();
  const space = await newSpace();
  await space.api.createCompany(`Óptica Demo ${uid}`);
  const root = await newSuperadmin();
  const page = await pageAs(root);
  await openConsole(page, 'Asistentes');
  const row = spaceRow(page, space);
  await expect(row).toContainText('Sin asistente');
  await row.getByRole('button', { name: `Crear asistente de ${space.name}` }).click();
  const create = page.getByRole('dialog', { name: `Crear el asistente de ${space.name}` });
  const username = `asistente-${space.slug}`;
  await expect(create.getByLabel('Usuario')).toHaveValue(username);
  await create.getByRole('button', { name: 'Crear asistente' }).click();

  const credentials = page.getByRole('dialog', { name: 'Contraseña del asistente' });
  const shown = credentials.locator('[data-password]');
  const close = credentials.locator('footer').getByRole('button', { name: 'Cerrar', exact: true });
  await expect(credentials).toContainText('Guárdala ahora: no se vuelve a mostrar.');
  const password = (await shown.textContent()) ?? '';
  expect(password).toMatch(/^[\w-]{24,}$/);
  // Closed by mistake, it asks before the password is gone.
  await close.click();
  await answer(page, '¿Cerrar sin guardar la contraseña?', 'Volver');
  const [download] = await Promise.all([page.waitForEvent('download'), credentials.getByRole('button', { name: 'Descargar archivo' }).click()]);
  expect(download.suggestedFilename()).toBe(`soporte-${space.slug}.env`);
  const lines = (await readFile(await download.path(), 'utf8')).split('\n').filter((line) => line && !line.startsWith('#'));
  expect(lines).toEqual([`MCP_USERNAME=${username}`, `MCP_PASSWORD=${password}`, `MCP_SPACE=${space.slug}`]);
  await close.click();
  await expect(credentials).toBeHidden();
  expect(await page.content()).not.toContain(password);
  await expect(row).toContainText(`Usuario ${username}`);

  // With what the file says, an MCP server is an agent of that space, without naming it, and of no other.
  const session = await login(username, password);
  expect(session.user).toMatchObject({ mustChangePassword: false, role: 'AGENT', space: { slug: space.slug } });
  const asAssistant = await Api.as(session.token);
  expect((await asAssistant.get<{ name: string }[]>('/api/companies')).map(({ name }) => name)).toEqual([`Óptica Demo ${uid}`]);
  await asAssistant.dispose();

  await row.getByRole('button', { name: `Nueva contraseña del asistente de ${space.name}` }).click();
  await answer(page, `¿Cambiar la contraseña del asistente de ${space.name}?`, 'Cambiar contraseña');
  await expect(credentials).toBeVisible();
  const next = (await shown.textContent()) ?? '';
  expect(next).not.toBe(password);
  await close.click();
  await answer(page, '¿Cerrar sin guardar la contraseña?', 'Cerrar');
  await expect(credentials).toBeHidden();
  expect([await loginStatus(username, password), await loginStatus(username, next)]).toEqual([401, 200]);

  await row.getByRole('button', { name: `Quitar el asistente de ${space.name}` }).click();
  await answer(page, `¿Quitar el asistente de ${space.name}?`, 'Quitar asistente');
  await expect(toast(page, 'Asistente quitado')).toBeVisible();
  await expect(row).toContainText('Sin asistente');
  expect(await loginStatus(username, next)).toBe(401);
  // The place is free, and the username is still of the one that was there.
  await row.getByRole('button', { name: `Crear asistente de ${space.name}` }).click();
  await expect(create.getByLabel('Usuario')).toHaveValue(/^asistente-.+-2$/);
  await create.getByRole('button', { name: 'Cancelar' }).click();

  expect(await doneBy(root)).toEqual([
    ['user.created', null],
    ['memberships.added', space.id],
    ['user.password_reset', null],
    ['user.password_reset', space.id],
    ['memberships.removed', space.id],
    ['user.deactivated', null],
  ]);
  await expectNotAudited(password, next);
});

test('sin respuesta del servidor, cada lista lo dice y se puede reintentar', async ({ newSuperadmin, pageAs }) => {
  const page = await pageAs(await newSuperadmin());
  for (const [path, calls, message] of [
    ['/consola/espacios', '**/api/admin/spaces', 'No se pudieron cargar los espacios: '],
    ['/consola/usuarios', '**/api/admin/users*', 'No se pudieron cargar los usuarios: '],
    ['/consola/asistentes', '**/api/admin/assistants', 'No se pudieron cargar los asistentes: '],
  ] as const) {
    await page.route(calls, (route) => route.abort());
    await page.goto(path);
    const error = page.getByRole('main').getByText(message);
    await expect(error).toBeVisible();
    await expect(announced(page, 'assertive')).toContainText(message);
    await page.unroute(calls);
    await page.getByRole('button', { name: 'Reintentar' }).click();
    await expect(error).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('listitem').first()).toBeVisible();
  }
});
