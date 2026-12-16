import { FIRST_SPACE } from '../support/accounts';
import { Api, login, loginStatus } from '../support/api';
import { auditRows } from '../support/database-rules';
import type { AuditRow } from '../support/database-rules';
import { expect, test } from '../support/fixtures';
import { sqlInt, sqlText } from '../support/stack';

// What the audit keeps of the work of the team (docs/multi-tenant.md 5 and phase 1E). No screen shows it
// yet, so it is read in the database. What each row says is for the tests of the API: here, that the
// rows are there, through nginx and the role the API connects as, with who, where and when from. The
// hours of the SLA, the reminders, the logo and the AI are of every test of this stack, so nothing
// here changes them.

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
    await ok('PATCH', `/api/users/${person.id}`, { role: 'ADMIN' });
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
    expect((await asAdmin.attempt('PATCH', `/api/users/${admin.id}`, { role: 'AGENT' })).status).toBe(400);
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
