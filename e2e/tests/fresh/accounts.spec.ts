import { FIRST_SPACE, getJson, oneTeam, sessionOf, storedAccounts, SYSTEM_ROLES } from '../../support/accounts';
import type { SpaceRole } from '../../support/accounts';
import { login } from '../../support/api';
import type { Role, User } from '../../support/api';
import { ADMIN_PASSWORD, ADMIN_USERNAME, STACK_ENV } from '../../support/env';
import { expect, test } from '../../support/fixtures';

// The suite "fresh", the accounts of a new installation (docs/multi-tenant.md, phase 1D): who is the
// superadmin, and the space and the role of each user of the .env. The rest of what the first start
// leaves is in fresh-install.spec.ts. Only reads, as it does.

/** The user the API makes from ADMIN_USERNAME of the .env of the stack. */
const ADMIN = { username: ADMIN_USERNAME.trim().toLowerCase(), name: STACK_ENV.ADMIN_NAME ?? 'Administrador', role: 'ADMIN' as Role, superadmin: true };

/** The user the MCP server logs in with, which the API makes from MCP_USERNAME: an agent. */
const ASSISTANT = { username: (STACK_ENV.MCP_USERNAME || 'claude').trim().toLowerCase(), name: STACK_ENV.MCP_NAME || 'Claude', role: 'AGENT' as Role, superadmin: false };

test.describe('las cuentas de una instalación nueva', () => {
  // Starts with no session: the admin logs in through the login screen.
  test.use({ storageState: { cookies: [], origins: [] } });

  test('el admin del .env es el superadministrador y entra a Espacio 1 como Administrador, y el asistente, como Agente', async () => {
    const admin = await login(ADMIN_USERNAME, ADMIN_PASSWORD);
    expect(admin.user).toEqual(sessionOf(ADMIN));
    // On a stack without the assistant, this fails instead of passing with that part left out.
    const mcpPassword = STACK_ENV.MCP_PASSWORD ?? '';
    expect(mcpPassword, 'la contraseña del asistente del MCP: levanta la pila con npm run stack:up -- --mcp').not.toBe('');
    const assistant = await login(ASSISTANT.username, mcpPassword);
    expect(assistant.user).toEqual(sessionOf(ASSISTANT));

    // As stored, with nobody else marked and both in that space and in no other.
    expect(await storedAccounts()).toEqual(oneTeam([{ ...ADMIN, active: true }, { ...ASSISTANT, active: true, assistant: true }]));
  });

  test('la lista de usuarios dice el rol de cada uno y quién es el superadministrador, y los roles son los dos de siempre', async ({ request }) => {
    const { token } = await login(ADMIN_USERNAME, ADMIN_PASSWORD);
    const users = await getJson<User[]>(request, token, '/api/users');
    expect(users).toHaveLength(2);
    for (const { username, role, superadmin } of [ADMIN, ASSISTANT]) {
      const spaceRole = { id: expect.any(Number), name: SYSTEM_ROLES[role], systemKey: role };
      expect(users.find((user) => user.username === username), username).toMatchObject({ role, superadmin, assistant: username === ASSISTANT.username, spaceRole });
    }
    const roles = await getJson<SpaceRole[]>(request, token, '/api/roles');
    expect(roles.map((role) => role.name).sort()).toEqual(Object.values(SYSTEM_ROLES).sort());
  });

  test('con un solo equipo, la pantalla no nombra el espacio en el que se trabaja', async ({ page }) => {
    await page.goto('/');
    await page.getByLabel('Usuario').fill(ADMIN_USERNAME);
    await page.getByLabel('Contraseña', { exact: true }).fill(ADMIN_PASSWORD);
    await page.getByRole('button', { name: 'Ingresar', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();
    await expect(page.getByText(STACK_ENV.ADMIN_NAME ?? 'Administrador', { exact: true })).toBeVisible();
    // Loaded, with its list: what the screen says by then is all it says.
    await expect(page.getByText('Todavía no hay casos.')).toBeVisible();
    await expect(page.getByText(FIRST_SPACE.name)).toHaveCount(0);
  });
});
