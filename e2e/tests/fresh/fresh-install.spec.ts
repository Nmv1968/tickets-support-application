import type { APIRequestContext } from '@playwright/test';
import { login } from '../../support/api';
import type { User } from '../../support/api';
import { ADMIN_PASSWORD, ADMIN_USERNAME, repoFile, STACK_ENV } from '../../support/env';
import { expect, test } from '../../support/fixtures';

// The suite "fresh": an installation that has just started for the first time, on a stack of its
// own (`npm run stack:up -- --mcp`) that no other test touched. Only reads: it can run more than once.

/** The strings of the array `name` of api/src/spaces/space-provisioner.ts, what the first start writes. */
function seedList(name: string): string[] {
  const source = repoFile('api', 'src', 'spaces', 'space-provisioner.ts');
  const start = source.indexOf(`const ${name} = [`);
  expect(start, `${name} en api/src/spaces/space-provisioner.ts`).toBeGreaterThan(-1);
  return [...source.slice(start, source.indexOf('];', start)).matchAll(/'([^']*)'/g)].map((match) => match[1]);
}

/** The hours of INITIAL_SLA of api/src/spaces/space-provisioner.ts, by priority. */
function seedSla(): Record<string, number> {
  const line = repoFile('api', 'src', 'spaces', 'space-provisioner.ts')
    .split('\n')
    .find((text) => /^(export )?const INITIAL_SLA\b/.test(text));
  expect(line, 'INITIAL_SLA en api/src/spaces/space-provisioner.ts').toBeTruthy();
  return Object.fromEntries([...(line ?? '').matchAll(/([A-Z]+): (\d+)/g)].map((match) => [match[1], Number(match[2])]));
}

/** GET of the API with a session of the admin of the .env; fails with its answer when it is refused. */
async function adminGet<T>(request: APIRequestContext, path: string, params?: Record<string, string>): Promise<T> {
  const { token } = await login(ADMIN_USERNAME, ADMIN_PASSWORD);
  const response = await request.get(path, { headers: { Authorization: `Bearer ${token}` }, params });
  expect(response.ok(), `${path} → ${response.status()} ${await response.text()}`).toBe(true);
  return (await response.json()) as T;
}

test.describe('instalación nueva', () => {
  // Starts with no session: the first thing a new installation sees is the login screen.
  test.use({ storageState: { cookies: [], origins: [] } });

  test('el admin del .env ingresa por la pantalla de login y no hay ningún caso', async ({ page }) => {
    expect(ADMIN_PASSWORD, 'la contraseña del admin del .env de la pila').not.toBe('');
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Usuario').fill(ADMIN_USERNAME);
    await page.getByLabel('Contraseña', { exact: true }).fill(ADMIN_PASSWORD);
    await page.getByRole('button', { name: 'Ingresar', exact: true }).click();

    await expect(page).toHaveURL(/\/casos$/);
    await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();
    await expect(page.getByText(STACK_ENV.ADMIN_NAME ?? 'Administrador', { exact: true })).toBeVisible();
    // The list of a new installation says how to register the first case.
    await expect(page.getByText('Todavía no hay casos.')).toBeVisible();
  });

  test('trae los módulos y el SLA iniciales, y ningún caso ni otro catálogo', async ({ request }) => {
    const modules = await adminGet<{ name: string; parentId: number | null; active: boolean }[]>(request, '/api/modules', { all: '1' });
    expect(modules.map((module) => module.name).sort()).toEqual(seedList('INITIAL_MODULES').sort());
    expect(modules.every((module) => module.parentId === null && module.active)).toBe(true);

    const sla = await adminGet<{ priority: string; hours: number }[]>(request, '/api/sla');
    expect(Object.fromEntries(sla.map((item) => [item.priority, item.hours]))).toEqual(seedSla());

    const tickets = await adminGet<{ total: number }>(request, '/api/tickets', { archived: 'all' });
    expect(tickets.total).toBe(0);
    for (const catalog of ['companies', 'assignees', 'support-types']) {
      expect(await adminGet<unknown[]>(request, `/api/${catalog}`), catalog).toEqual([]);
    }
  });

  test('los únicos usuarios son el admin del .env y el asistente del MCP', async ({ request }) => {
    // The suite checks the assistant as well: on a stack without it, this test fails instead of
    // passing with that part left out.
    const mcpPassword = STACK_ENV.MCP_PASSWORD ?? '';
    expect(mcpPassword, 'la contraseña del asistente del MCP: levanta la pila con npm run stack:up -- --mcp').not.toBe('');
    const users = await adminGet<(User & { canLogin: boolean })[]>(request, '/api/users');
    const admin = { username: ADMIN_USERNAME.trim().toLowerCase(), name: STACK_ENV.ADMIN_NAME ?? 'Administrador', role: 'ADMIN', active: true, canLogin: true };

    // The user the MCP server logs in with: an agent, made at start-up with the password of the .env.
    const assistant = { username: (STACK_ENV.MCP_USERNAME || 'claude').trim().toLowerCase(), name: STACK_ENV.MCP_NAME || 'Claude', role: 'AGENT', active: true, canLogin: true };
    const session = await login(assistant.username, mcpPassword);
    expect(session.user).toMatchObject({ username: assistant.username, role: 'AGENT' });

    const byName = (a: { username: string }, b: { username: string }): number => a.username.localeCompare(b.username);
    expect(users.map(({ username, name, role, active, canLogin }) => ({ username, name, role, active, canLogin })).sort(byName)).toEqual([admin, assistant].sort(byName));
  });
});
