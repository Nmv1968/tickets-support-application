import type { Locator, Page } from '@playwright/test';
import { FIRST_SPACE } from '../support/accounts';
import { Api, login, loginStatus } from '../support/api';
import { openConsole } from '../support/console';
import { auditRows } from '../support/database-rules';
import type { AuditRow } from '../support/database-rules';
import { expect, test } from '../support/fixtures';
import { openSettingsTab, trackApi } from '../support/screens';
import { sqlInt, sqlText } from '../support/stack';
import { chooseOption } from '../support/ui';

// What the audit keeps of the work of the team (docs/multi-tenant.md 5 and phase 1E), read in the
// database, and who sees it in which screen (phase 5). What each row says is for the tests of the API,
// and each sentence for the ones of the web: here, that the rows are there, through nginx and the role
// the API connects as, with who, where and when from. The hours of the SLA, the reminders, the logo and
// the AI are of every test of this stack, so nothing here changes them. The alerts are in alerts.spec.ts.

/** The rows of what this user did, once there are `count`: those of what is not a change come after the answer. */
async function rowsOf(username: string, count: number): Promise<AuditRow[]> {
  const where = `"actorUsername" = ${sqlText(username)}`;
  await expect.poll(async () => (await auditRows(where)).length, { message: `las filas de ${username} en la auditoría` }).toBe(count);
  return auditRows(where);
}

test('cada acción de un administrador deja su fila: quién, en qué espacio, sobre qué y desde dónde', async ({ newUser, uid, userAgent }) => {
  const admin = await newUser('ADMIN');
  const asAdmin = await Api.loggedIn(admin);
  const ok = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, data?: unknown): Promise<void> => {
    const answer = await asAdmin.attempt(method, path, data);
    expect([200, 201, 204], `${method} ${path} → ${answer.status} ${String(answer.message)}`).toContain(answer.status);
  };
  const expected: { action: string; target: [string, number] | null; details: unknown }[] = [];

  try {
    expected.push({ action: 'auth.login_succeeded', target: null, details: null });
    // They are in one space: the login takes them in to it.
    expected.push({ action: 'auth.space_entered', target: null, details: { viaSuperadmin: false } });

    const username = `e2e.${uid}.auditado`;
    const person = await asAdmin.createUser({ username, name: `Persona Demo ${uid}`, password: `clave-${uid}` });
    const user: [string, number] = ['user', person.id];
    const agent = { id: expect.any(Number), name: 'Agente' };
    const administrator = { id: expect.any(Number), name: 'Administrador' };
    expected.push({ action: 'users.created', target: user, details: { username, name: person.name, role: agent } });
    await ok('PATCH', `/api/users/${person.id}`, { name: `Persona Dos ${uid}`, password: `otra-${uid}` });
    expected.push({ action: 'users.updated', target: user, details: { username, before: { name: person.name }, after: { name: `Persona Dos ${uid}` }, passwordReset: true } });
    await ok('PATCH', `/api/users/${person.id}`, { roleId: await asAdmin.roleId('ADMIN') });
    expected.push({ action: 'memberships.role_changed', target: user, details: { username, before: agent, after: administrator } });
    await ok('PATCH', `/api/users/${person.id}`, { active: false });
    expected.push({ action: 'memberships.deactivated', target: user, details: { username } });
    // Once more, as it already is: nothing changed, so there is nothing to keep.
    await ok('PATCH', `/api/users/${person.id}`, { active: false });

    const spare = await asAdmin.createCompany(`Vidriería Demo ${uid}`);
    expected.push({ action: 'catalog.company.created', target: ['company', spare.id], details: { name: spare.name, active: true } });
    await ok('PATCH', `/api/companies/${spare.id}`, { name: `Vidriería Norte ${uid}` });
    expected.push({
      action: 'catalog.company.updated',
      target: ['company', spare.id],
      details: { before: { name: spare.name }, after: { name: `Vidriería Norte ${uid}` }, reindexedCases: 0 },
    });
    await ok('DELETE', `/api/companies/${spare.id}`);
    expected.push({ action: 'catalog.company.deleted', target: ['company', spare.id], details: { name: `Vidriería Norte ${uid}`, active: true } });
    const type = await asAdmin.createSupportType(`Visita ${uid}`, '#0c7beb');
    expected.push({ action: 'catalog.supportType.created', target: ['supportType', type.id], details: { name: type.name, active: true, color: '#0c7beb' } });
    const module = await asAdmin.createModule(`Bodega ${uid}`);
    expected.push({ action: 'catalog.module.created', target: ['module', module.id], details: { name: `Bodega ${uid}`, active: true, parent: null } });

    const company = await asAdmin.createCompany(`Imprenta Demo ${uid}`);
    expected.push({ action: 'catalog.company.created', target: ['company', company.id], details: { name: company.name, active: true } });
    const sheet = ['Fecha,Empresa,Descripción', `2026-10-05,${company.name},Importado uno ${uid}`, `2026-10-06,${company.name},Importado dos ${uid}`].join('\n');
    await asAdmin.importSheet({ name: 'casos.csv', mimeType: 'text/csv', buffer: Buffer.from(sheet, 'utf8') });
    expected.push({
      action: 'import.completed',
      target: null,
      details: { file: 'casos.csv', rows: 2, created: 2, rejected: 0, duplicates: 0, newNames: { companies: [], assignees: [], supportTypes: [] } },
    });
    await ok('GET', `/api/export/xlsx?q=${uid}`);
    expected.push({ action: 'export.cases', target: null, details: { format: 'xlsx', filters: expect.objectContaining({ q: uid }), count: 2 } });
    await ok('GET', '/api/dashboard/export/pdf?from=2026-10-05&to=2026-10-06');
    expected.push({
      action: 'export.dashboard_report',
      target: null,
      details: { format: 'pdf', period: { from: '2026-10-05', to: '2026-10-06' }, archived: expect.any(String), count: expect.any(Number) },
    });
    // Registering and editing a case stays in its own history, which goes with it: the audit keeps that it was deleted.
    const ticket = await asAdmin.createTicket({ companyId: company.id, description: `Caso que se borra ${uid}` });
    await asAdmin.updateTicket(ticket.id, { status: 'RESOLVED' });
    await ok('DELETE', `/api/tickets/${ticket.id}`);
    expected.push({ action: 'ticket.deleted', target: ['ticket', ticket.id], details: { code: ticket.code } });
  } finally {
    await asAdmin.dispose();
  }

  const rows = await rowsOf(admin.username, expected.length);
  const byAction = (a: { action: string }, b: { action: string }): number => (a.action < b.action ? -1 : a.action > b.action ? 1 : 0);
  expect([...rows].sort(byAction)).toEqual(
    [...expected].sort(byAction).map(({ action, target, details }) => ({
      // A login is of the whole installation, and so is in no space.
      spaceId: action === 'auth.login_succeeded' ? null : FIRST_SPACE.id,
      spaceSlug: action === 'auth.login_succeeded' ? null : FIRST_SPACE.slug,
      actorUserId: admin.id,
      actorUsername: admin.username,
      asSuperadmin: false,
      action,
      targetType: target?.[0] ?? null,
      targetId: target ? String(target[1]) : null,
      details,
      // The address of who asks, which nginx passes on, and not the one of nginx for the lack of it.
      ip: expect.stringMatching(/^[0-9a-f.:]+$/),
      userAgent,
    })),
  );
  // Neither of the two passwords is anywhere in them.
  expect(JSON.stringify(rows)).not.toMatch(new RegExp(`(clave|otra)-${uid}`));
});

test('lo que el API rechaza no deja ninguna fila, salvo el nombre de usuario que ya existe', async ({ newUser, uid }) => {
  const admin = await newUser('ADMIN');
  const asAdmin = await Api.loggedIn(admin);
  try {
    const company = await asAdmin.createCompany(`Panadería Demo ${uid}`);
    const ticket = await asAdmin.createTicket({ companyId: company.id, description: `Caso de la panadería ${uid}` });
    expect((await asAdmin.attempt('POST', '/api/companies', { name: company.name })).status).toBe(409);
    expect((await asAdmin.attempt('DELETE', `/api/companies/${company.id}`)).status, `la empresa del caso ${ticket.code}`).toBe(409);
    expect((await asAdmin.attempt('POST', '/api/users', { username: admin.username, name: 'Otro Nombre', password: 'otra-clave-123' })).status).toBe(409);
    expect((await asAdmin.attempt('PATCH', `/api/users/${admin.id}`, { roleId: await asAdmin.roleId('AGENT') })).status).toBe(400);
  } finally {
    await asAdmin.dispose();
  }
  // But a username that is taken: it tells that a user exists, maybe in another space, and who went on asking is kept.
  const rows = await rowsOf(admin.username, 4);
  expect(rows.map(({ action }) => action).sort()).toEqual(['auth.login_succeeded', 'auth.space_entered', 'catalog.company.created', 'users.create_conflict']);
});

test('un ingreso fallido deja el nombre de quien existe, y de quien no, solo una huella', async ({ newUser, uid }) => {
  const agent = await newUser();
  expect(await loginStatus(agent.username, 'no-es-su-clave')).toBe(401);
  const details = { username: agent.username, reason: 'wrong_password' };
  // In the audit of the installation, and a copy in the one of their space, for its administrators.
  const where = `"action" = 'auth.login_failed' AND "targetId" = ${sqlText(sqlInt(agent.id))}`;
  await expect
    .poll(async () => (await auditRows(where)).map(({ spaceId, actorUserId, actorUsername, targetType, details: kept }) => ({ spaceId, actorUserId, actorUsername, targetType, details: kept })))
    .toEqual([null, FIRST_SPACE.id].map((spaceId) => ({ spaceId, actorUserId: null, actorUsername: 'anonymous', targetType: 'user', details })));

  // Whatever somebody types in that box may be a password: its text is nowhere in the table.
  const typed = `no-existe-${uid}`;
  expect(await loginStatus(typed, 'cualquier-clave')).toBe(401);
  // The next row of the same writer, which goes in order: once it is there, the one before is too.
  await login(agent.username, agent.password);
  await rowsOf(agent.username, 2);
  const unknown = await auditRows(`"action" = 'auth.login_failed' AND "details" ->> 'reason' = 'unknown_user' AND ("details" ->> 'usernameLength')::int = ${sqlInt(typed.length)}`);
  expect(unknown.map((row) => row.details)).toContainEqual({ usernameHash: expect.stringMatching(/^[0-9a-f]+$/), usernameLength: typed.length, reason: 'unknown_user' });
  expect(await auditRows(`position(${sqlText(typed)} in "AuditLog"::text) > 0`)).toEqual([]);
});

/** What the list of events says, a line for each, the newest first. */
const sentences = (page: Page): Locator => page.locator('[data-audit] summary > span > span:first-child');

/** Configuración > Auditoría, with its list read. */
async function openAudit(page: Page): Promise<void> {
  await trackApi(page);
  await page.goto('/configuracion');
  await openSettingsTab(page, { name: 'Auditoría', ready: () => page.getByRole('list', { name: 'Eventos de auditoría' }) });
}

test('un administrador lee en Configuración lo que pasó en su espacio, y un superadmin lo de todos en la consola', async ({ uid, newSpace, newUser, newSuperadmin, pageAs }) => {
  const [space, other] = [await newSpace(), await newSpace()];
  const [admin, root] = [await newUser('ADMIN'), await newSuperadmin()];
  await space.api.addMember(space, admin, 'ADMIN');
  await space.api.createCompany(`Ferretería Demo ${uid}`);
  await other.api.createCompany(`Librería Demo ${uid}`);

  await test.step('en Configuración, lo suyo, con sus filtros y sus detalles', async () => {
    const page = await pageAs(admin, { space: space.slug });
    // Their login and their entry to the space, which are written after the answers.
    await rowsOf(admin.username, 2);
    await openAudit(page);
    const created = page.locator('[data-audit="catalog.company.created"]');
    await expect(created).toHaveCount(1);
    await expect(sentences(page).filter({ hasText: `Creó la empresa «Ferretería Demo ${uid}»` })).toBeVisible();
    await expect(page.getByRole('tabpanel')).not.toContainText(`Librería Demo ${uid}`);
    await created.locator('summary').click();
    await expect(created).toContainText(/Dirección IP\s*[0-9a-f.:]+/);
    await expect(created).toContainText('catalog.company.created, n.º');

    const actions = page.getByRole('combobox', { name: 'Qué hizo' });
    await chooseOption(actions, 'Empresa creada');
    await expect(sentences(page)).toHaveText([`Creó la empresa «Ferretería Demo ${uid}»`]);
    await page.getByRole('button', { name: 'Limpiar filtros' }).click();
    await chooseOption(page.getByRole('combobox', { name: 'Quién' }), admin.username);
    await expect(sentences(page)).toHaveText(['Entró a trabajar']);
    // The day after today, in the time zone of the browser: nothing yet.
    await page.getByRole('button', { name: 'Limpiar filtros' }).click();
    const tomorrow = await page.evaluate(() => {
      const day = new Date();
      day.setDate(day.getDate() + 1);
      return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
    });
    await page.getByLabel('Desde', { exact: true }).fill(tomorrow);
    await expect(page.getByText('Ningún evento coincide con los filtros.')).toBeVisible();
  });

  await test.step('en la consola, lo de todos, con lo que ocupa', async () => {
    const page = await pageAs(root, { space: FIRST_SPACE.slug });
    await openConsole(page, 'Auditoría');
    await expect(page.getByText(/^La tabla de auditoría ocupa [\d.]+ (KB|MB) en la base de datos\.$/)).toBeVisible();
    const spaces = page.getByRole('combobox', { name: 'Espacio', exact: true });
    for (const [item, company] of [[space, `Ferretería Demo ${uid}`], [other, `Librería Demo ${uid}`]] as const) {
      await chooseOption(spaces, item.name, item.name);
      await expect(sentences(page).filter({ hasText: `Creó la empresa «${company}»` })).toBeVisible();
      await expect(page.locator('[data-audit] [data-space]').filter({ hasNotText: item.name })).toHaveCount(0);
    }
    // What is of no space: who made each one.
    await chooseOption(spaces, 'Toda la instalación (sin espacio)');
    await expect(page.locator('[data-audit] [data-space]').filter({ hasNotText: 'Toda la instalación' })).toHaveCount(0);
    await chooseOption(page.getByRole('combobox', { name: 'Qué hizo' }), 'Espacio creado');
    await expect(sentences(page).filter({ hasText: `Creó el espacio «${space.name}»` })).toBeVisible();
  });
});

// In a space of the test: the first one has only the two roles of every space.
test('lo que pasa con los roles del espacio y con quien sale de él deja su fila, que se lee con sus palabras', async ({ uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const [admin, person] = [await newUser('ADMIN', space), await newUser('AGENT', space)];
  const asAdmin = await Api.loggedIn(admin);
  let role: { id: number };
  try {
    role = await asAdmin.createRole('Supervisión', ['casos.ver', 'casos.cerrar']);
    await asAdmin.send('PATCH', `/api/roles/${role.id}`, { name: 'Consulta', permissions: ['casos.ver', 'dashboard.ver', 'exportar'] });
    // As it already is: nothing changed, so there is nothing to keep.
    await asAdmin.send('PATCH', `/api/roles/${role.id}`, { name: 'Consulta' });
    await asAdmin.send('PATCH', `/api/users/${person.id}`, { roleId: role.id });
    await asAdmin.send('DELETE', `/api/users/${person.id}/membership`);
    await asAdmin.send('DELETE', `/api/roles/${role.id}`);
  } finally {
    await asAdmin.dispose();
  }

  const [target, user] = [
    { targetType: 'role', targetId: String(role.id) },
    { targetType: 'user', targetId: String(person.id) },
  ];
  const given = { id: role.id, name: 'Consulta' };
  const rows = (await rowsOf(admin.username, 7)).filter(({ action }) => !action.startsWith('auth.'));
  for (const row of rows) expect(row).toMatchObject({ spaceId: space.id, spaceSlug: space.slug, actorUserId: admin.id, asSuperadmin: false });
  expect(rows.map(({ action, targetType, targetId, details }) => ({ action, targetType, targetId, details }))).toEqual([
    { action: 'roles.created', ...target, details: { name: 'Supervisión', permissions: ['casos.ver', 'casos.cerrar'] } },
    {
      action: 'roles.updated',
      ...target,
      details: { name: 'Supervisión', before: { name: 'Supervisión' }, after: { name: 'Consulta' }, granted: ['exportar', 'dashboard.ver'], revoked: ['casos.cerrar'] },
    },
    { action: 'memberships.role_changed', ...user, details: { username: person.username, before: { id: expect.any(Number), name: 'Agente' }, after: given } },
    { action: 'memberships.removed', ...user, details: { username: person.username, role: given } },
    { action: 'roles.deleted', ...target, details: { name: 'Consulta', permissions: ['casos.ver', 'exportar', 'dashboard.ver'] } },
  ]);

  const page = await pageAs(admin);
  await openAudit(page);
  await chooseOption(page.getByRole('combobox', { name: 'Quién' }), admin.username);
  await chooseOption(page.getByRole('combobox', { name: 'Qué hizo' }), 'Roles: todo');
  await expect(sentences(page)).toHaveText([
    'Eliminó el rol «Consulta»',
    'Cambió el nombre del rol de «Supervisión» a «Consulta», y le dio 2 permisos y le quitó 1 permiso',
    'Creó el rol «Supervisión»',
  ]);
  const edited = page.locator('[data-audit="roles.updated"]');
  await edited.locator('summary').click();
  await expect(edited).toContainText(/Permisos que le dio\s*Exportar · Ver el dashboard/);
  await expect(edited).toContainText(/Permisos que le quitó\s*Resolver y reabrir casos/);
  await chooseOption(page.getByRole('combobox', { name: 'Qué hizo' }), 'Usuario quitado');
  await expect(sentences(page)).toHaveText([`Quitó a «${person.username}», que tenía el rol «Consulta»`]);
});

test('un agente no llega a la auditoría ni a las alertas, y nadie puede cambiar ni borrar una fila', async ({ api, newUser, newSuperadmin, pageAs }) => {
  const [agent, admin, root] = [await newUser(), await newUser('ADMIN'), await newSuperadmin()];
  const own = ['/api/audit', '/api/audit/actors', '/api/alerts'];
  const all = ['/api/admin/audit', '/api/admin/audit/actors', '/api/admin/alerts'];
  for (const [user, allowed, refused] of [[agent, [], [...own, ...all]], [admin, own, all], [root, [...own, ...all], []]] as const) {
    const session = await Api.loggedIn(user, FIRST_SPACE.slug);
    try {
      for (const path of allowed) expect((await session.attempt('GET', path)).status, `GET ${path} de ${user.username}`).toBe(200);
      for (const path of refused) expect((await session.attempt('GET', path)).status, `GET ${path} de ${user.username}`).toBe(403);
    } finally {
      await session.dispose();
    }
  }

  const page = await pageAs(agent);
  await page.goto('/configuracion');
  await expect(page.getByRole('tab', { name: 'Mi cuenta', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Auditoría', exact: true })).toHaveCount(0);

  // There is no route to change one, for whoever asks: a superadmin who administers the space.
  const { items } = await api.get<{ items: { id: string }[] }>('/api/audit?limit=1');
  const row = items[0].id;
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    for (const path of ['/api/audit', `/api/audit/${row}`, '/api/admin/audit', `/api/admin/audit/${row}`]) {
      expect((await api.attempt(method, path, {})).status, `${method} ${path}`).toBe(404);
    }
  }
  expect(await auditRows(`id = ${sqlInt(Number(row))}`)).toHaveLength(1);
});
