import { ADMIN_PERMISSIONS, AGENT_PERMISSIONS, FIRST_SPACE, getJson, markUser, sessionOf, SYSTEM_ROLES } from '../support/accounts';
import type { SpaceRole, UserRole } from '../support/accounts';
import { Api, login, loginStatus } from '../support/api';
import type { User } from '../support/api';
import { ADMIN_USERNAME, STACK_ENV } from '../support/env';
import { expect, test } from '../support/fixtures';
import { adminToken } from '../support/session';
import { selectBox, toast } from '../support/ui';

// The roles of the space and the accounts an administrator of it does not change (docs/multi-tenant.md,
// phase 1D and Q5). What an administrator and an agent see and may do, as in the v1, and the roles of the
// team are in roles-permissions.spec.ts: those are made in a space of their own, and here the first one
// has only the two of every space.

/** What an administrator of the space reads when the account is for a superadmin to change. */
const SUPERADMIN_ONLY = { status: 403, message: 'Solo un superadministrador puede cambiar esta cuenta.' };

/** The id of one of the roles every space has, as GET /roles gives it. */
function roleId(roles: SpaceRole[], systemKey: UserRole['systemKey']): number {
  const role = roles.find((item) => item.systemKey === systemKey);
  if (!role) throw new Error(`GET /api/roles no trae el rol ${systemKey}.`);
  return role.id;
}

/** The row of this user, as the list of users gives it now. */
async function listed(api: Api, id: number): Promise<User | undefined> {
  return (await api.users()).find((user) => user.id === id);
}

test('un administrador del espacio no puede tomar la cuenta de un superadministrador', async ({ request, api, newUser }) => {
  // A superadmin of its own: if a change went through, the session of the admin of the stack, which
  // every other test works with, would be the one to fall.
  const superadmin = await newUser('ADMIN');
  await markUser(superadmin.id, 'isSuperadmin');
  const second = await newUser('ADMIN');
  // A superadmin says in which space: there is more than one.
  const session = await login(superadmin.username, superadmin.password, FIRST_SPACE.slug);
  expect(session.user).toEqual(sessionOf({ ...superadmin, role: 'ADMIN', superadmin: true }));
  const roles = await getJson<SpaceRole[]>(request, session.token, '/api/roles', FIRST_SPACE.slug);
  const before = await listed(api, superadmin.id);
  expect(before).toMatchObject({ role: 'ADMIN', active: true, superadmin: true });

  const asSecond = await Api.loggedIn(second);
  try {
    for (const change of [{ name: 'Otro Nombre' }, { password: 'otra-clave-123' }, { active: false }, { roleId: roleId(roles, 'AGENT') }]) {
      expect(await asSecond.attempt('PATCH', `/api/users/${superadmin.id}`, change), JSON.stringify(change)).toEqual(SUPERADMIN_ONLY);
    }
    // Nor the admin of the .env, which is the superadmin of every installation.
    const { id, name } = (await api.users()).find((user) => user.username === ADMIN_USERNAME) as User;
    expect(await asSecond.attempt('PATCH', `/api/users/${id}`, { name: `${name} bis` })).toEqual(SUPERADMIN_ONLY);
    expect((await listed(api, id))?.name).toBe(name);
  } finally {
    await asSecond.dispose();
  }

  // Nothing of it changed: the same row, the same password, and the session it had goes on.
  expect(await listed(api, superadmin.id)).toEqual(before);
  expect(await loginStatus(superadmin.username, superadmin.password)).toBe(200);
  expect(await getJson(request, session.token, '/api/auth/me', FIRST_SPACE.slug)).toEqual({ ...session.user, multiSpace: true });
});

test('otro superadministrador sí puede cambiar la cuenta de un superadministrador', async ({ api, newUser }) => {
  const superadmin = await newUser('ADMIN');
  await markUser(superadmin.id, 'isSuperadmin');
  const next = `${superadmin.password}-otra`;

  // `api` is the admin of the .env.
  expect((await api.attempt('PATCH', `/api/users/${superadmin.id}`, { name: `${superadmin.name} bis`, password: next })).status).toBe(200);
  expect(await listed(api, superadmin.id)).toMatchObject({ name: `${superadmin.name} bis`, role: 'ADMIN', active: true, superadmin: true });
  expect(await loginStatus(superadmin.username, superadmin.password)).toBe(401);
  expect(await loginStatus(superadmin.username, next)).toBe(200);
});

test('en Usuarios, la fila del superadministrador no se puede cambiar y las demás sí', async ({ page: ofTheAdmin, newUser, pageAs }) => {
  const second = await newUser('ADMIN');
  const agent = await newUser();
  const page = await pageAs(second);
  await page.goto('/configuracion');
  await expect(page.getByRole('tab', { name: 'Usuarios', selected: true })).toBeVisible();

  // By the username under the name, which no other cell of the table has.
  const row = page.getByRole('row').filter({ has: page.getByText(ADMIN_USERNAME, { exact: true }) });
  // The label of its role in the space, as in the v1.
  await expect(row.getByRole('cell', { name: SYSTEM_ROLES.ADMIN, exact: true })).toBeVisible();
  await expect(row.getByText('Puede ingresar', { exact: true })).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
  await expect(row.getByRole('textbox')).toHaveCount(0);
  await expect(row.getByRole('combobox')).toHaveCount(0);

  // The rest of the team is still theirs to manage.
  const other = page.getByRole('row').filter({ hasText: agent.username });
  await expect(other.getByRole('button')).toHaveText(['Contraseña', 'Desactivar', 'Quitar del espacio']);
  await expect(selectBox(other.getByRole('combobox', { name: `Rol de ${agent.name}`, exact: true }))).toBeVisible();
  const name = other.getByRole('textbox', { name: `Nombre de ${agent.username}`, exact: true });
  await name.fill(`${agent.name} bis`);
  await name.press('Enter');
  await expect(toast(page, 'Nombre actualizado')).toBeVisible();

  // A superadmin changes their own name there, as any administrator their own.
  await ofTheAdmin.goto('/configuracion');
  await expect(ofTheAdmin.getByRole('textbox', { name: `Nombre de ${ADMIN_USERNAME}`, exact: true })).toBeEditable();
});

test('un administrador que no es superadministrador sigue manejando a los demás usuarios', async ({ request, newUser }) => {
  const second = await newUser('ADMIN');
  const agent = await newUser();
  const token = (await login(second.username, second.password)).token;
  const asSecond = await Api.as(token);
  const roles = await getJson<SpaceRole[]>(request, token, '/api/roles');
  const path = `/api/users/${agent.id}`;
  const next = `${agent.password}-otra`;

  try {
    expect((await asSecond.attempt('PATCH', path, { roleId: roleId(roles, 'ADMIN') })).status).toBe(200);
    expect((await listed(asSecond, agent.id))?.role).toBe('ADMIN');
    expect((await asSecond.attempt('PATCH', path, { roleId: roleId(roles, 'AGENT') })).status).toBe(200);
    expect((await listed(asSecond, agent.id))?.role).toBe('AGENT');

    expect((await asSecond.attempt('PATCH', path, { password: next })).status).toBe(200);
    expect(await loginStatus(agent.username, agent.password)).toBe(401);

    // Deactivated, the right password is refused as a wrong one; activated again, it logs in.
    expect((await asSecond.attempt('PATCH', path, { active: false })).status).toBe(200);
    expect((await listed(asSecond, agent.id))?.active).toBe(false);
    expect(await asSecond.attempt('POST', '/api/auth/login', { username: agent.username, password: next })).toEqual({
      status: 401,
      message: 'Usuario o contraseña incorrectos',
    });
    expect((await asSecond.attempt('PATCH', path, { active: true })).status).toBe(200);
    expect(await loginStatus(agent.username, next)).toBe(200);
  } finally {
    await asSecond.dispose();
  }
});

test('al asistente del MCP no se le puede dar otro rol, y en Usuarios no se ofrece', async ({ api, newUser, page }) => {
  // One made here: the stack of these tests has no assistant of the .env.
  const assistant = await newUser();
  await markUser(assistant.id, 'isAssistant');
  expect(await api.attempt('PATCH', `/api/users/${assistant.id}`, { roleId: await api.roleId('ADMIN') })).toEqual({
    status: 409,
    message: 'El usuario del asistente siempre tiene el rol Agente.',
  });
  expect(await listed(api, assistant.id)).toMatchObject({ role: 'AGENT', assistant: true });

  await page.goto('/configuracion');
  const row = page.getByRole('row').filter({ has: page.getByText(assistant.username, { exact: true }) });
  await expect(row.getByRole('button')).toHaveText(['Contraseña', 'Desactivar', 'Quitar del espacio']);
  await expect(row.getByRole('combobox')).toHaveCount(0);
});

test('nadie crea desde Usuarios los nombres de usuario del .env, que son del arranque', async ({ api }) => {
  // The one of the assistant as well, which this stack does not have: whoever made it would know the
  // password of the user a later start takes as its own. The answer is the one of any name in use.
  for (const username of [ADMIN_USERNAME, STACK_ENV.MCP_USERNAME || 'claude']) {
    expect(await api.attempt('POST', '/api/users', { username: username.toUpperCase(), name: 'Otro Nombre', password: 'otra-clave-123' }), username).toEqual({
      status: 409,
      message: 'Ya existe un usuario con ese nombre de usuario',
    });
  }
});

test('un agente recibe solo el nombre de los usuarios, y los roles del espacio con sus permisos', async ({ request, newUser }) => {
  const agent = await newUser();
  const { token, user } = await login(agent.username, agent.password);
  expect(user).toEqual(sessionOf({ ...agent, role: 'AGENT' }));

  // Who registered a case is a name for them: neither the username nor the role, the state or the password.
  const users = await getJson<Partial<User>[]>(request, token, '/api/users');
  expect(users).toContainEqual({ id: agent.id, name: agent.name });
  for (const row of users) expect(Object.keys(row).sort()).toEqual(['id', 'name']);

  // The two roles every space has. Whoever manages the users reads the same ones.
  const roles = await getJson<SpaceRole[]>(request, token, '/api/roles');
  expect([...roles].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { id: expect.any(Number), name: SYSTEM_ROLES.ADMIN, systemKey: 'ADMIN', permissions: ADMIN_PERMISSIONS },
    { id: expect.any(Number), name: SYSTEM_ROLES.AGENT, systemKey: 'AGENT', permissions: AGENT_PERMISSIONS },
  ]);
  expect(await getJson(request, adminToken(), '/api/roles', FIRST_SPACE.slug)).toEqual(roles);
});
