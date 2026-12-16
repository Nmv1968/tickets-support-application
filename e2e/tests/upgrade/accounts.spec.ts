import { getJson, oneTeam, sessionOf, storedAccounts, SYSTEM_ROLES } from '../../support/accounts';
import type { SpaceUser } from '../../support/accounts';
import { login, loginStatus } from '../../support/api';
import { expect, test } from '../../support/fixtures';
import { apiLog } from '../../support/stack';
import { accountsAfterStart, fixtureAdmin, snapshotFixture, upgradeSnapshot } from '../../support/upgrade';
import type { Fixture, UpgradeSnapshot } from '../../support/upgrade';

// The suite "upgrade", the accounts of the v1 after the update (docs/multi-tenant.md, phase 1D): the
// space, the role and the state of each one, who is the superadmin and which sessions go on. The
// rest of what an update must keep is in upgrade-v1.spec.ts, the role of the admin of the .env
// included. Only reads, and skips the same tests with a copy of a real installation.
// The snapshot has a session of each user from before the update, as the API of the v1 signs them.

/** The snapshot and its fixture, read once per worker. */
let given: { snapshot: UpgradeSnapshot; fixture: Fixture | null } | undefined;
function state(): { snapshot: UpgradeSnapshot; fixture: Fixture | null } {
  if (!given) {
    const snapshot = upgradeSnapshot();
    given = { snapshot, fixture: snapshotFixture(snapshot) };
  }
  return given;
}

/** Someone who can administer after the update, with the password: of the fixture, or given for a real copy. */
function administrator(): { username: string; password: string } | null {
  const { snapshot, fixture } = state();
  if (fixture) return fixtureAdmin(fixture, snapshot);
  const username = process.env.E2E_ADMIN_USERNAME;
  const password = process.env.E2E_ADMIN_PASSWORD;
  return username && password ? { username, password } : null;
}

/**
 * What the start-up of the API does with the admin of the .env besides its role, as the README tells
 * it ("Actualizar") and the table of seedSuperadmin in docs/multi-tenant.md 6.1. One line per variant
 * of the fixture (scripts/fixture-v1.mjs), and the backup without a variant.
 */
const ENV_ADMIN_AFTER: Record<string, { superadmin: boolean; sessionsGoOn: boolean }> = {
  // An active administrator with its password: the superadmin, and whoever was logged in goes on.
  '': { superadmin: true, sessionsGoOn: true },
  // Deactivated, and rosa.prueba is still an active administrator: the start-up leaves it alone, and
  // nobody is the superadmin.
  'env-admin-inactive': { superadmin: false, sessionsGoOn: false },
  // An agent, with rosa.prueba still an administrator: left alone as well, and it goes on as an agent.
  'env-admin-agent': { superadmin: false, sessionsGoOn: true },
  // No administrator could log in: the start-up gives it back its access, as the superadmin. Whoever
  // had a session of that account does not go on with it.
  'no-active-admin': { superadmin: true, sessionsGoOn: false },
  // Thousands of cases more and the users as they were: as without a variant.
  'many-cases': { superadmin: true, sessionsGoOn: true },
};

test.describe('las cuentas de una instalación v1 actualizada', () => {
  test('cada usuario queda en Espacio 1, y en ningún otro, con el rol y el estado que tenía', async () => {
    const { users, superadmins, assistants } = accountsAfterStart(state().snapshot.invariants.users);
    // Whoever was inactive still is, in the space and in the whole installation: the account keeps the
    // state it had. The marks are only of the users of the .env.
    expect(await storedAccounts()).toEqual(
      oneTeam(users.map(({ username, role, active }) => ({ username, role, active, superadmin: superadmins.includes(username), assistant: assistants.includes(username) }))),
    );
  });

  test('la lista de usuarios muestra a cada uno como en la v1', async ({ request }) => {
    const admin = administrator();
    test.skip(!admin, 'Sin E2E_ADMIN_USERNAME y E2E_ADMIN_PASSWORD de un administrador de la copia.');
    if (!admin) return;
    const { users, superadmins } = accountsAfterStart(state().snapshot.invariants.users);
    const listed = await getJson<SpaceUser[]>(request, (await login(admin.username, admin.password)).token, '/api/users');
    expect(
      listed
        .map(({ username, name, role, active, canLogin, superadmin, spaceRole }) => ({ username, name, role, active, hasPassword: canLogin, superadmin, spaceRole: spaceRole.name }))
        .sort((a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1 : 0)),
    ).toEqual(users.map((user) => ({ ...user, superadmin: superadmins.includes(user.username), spaceRole: SYSTEM_ROLES[user.role] })));
  });

  test('cada usuario del fixture ingresa con su contraseña de antes, salvo los inactivos', async () => {
    const { snapshot, fixture } = state();
    test.skip(!fixture, 'Copia de una instalación real: sin contraseñas.');
    if (!fixture) return;
    const { users, superadmins } = accountsAfterStart(snapshot.invariants.users);
    for (const { username, password } of fixture.users) {
      if (!password) continue;
      const user = users.find((item) => item.username === username);
      expect(user, username).toBeDefined();
      if (!user) continue;
      if (user.active) expect((await login(username, password)).user, username).toEqual(sessionOf({ ...user, superadmin: superadmins.includes(username) }));
      else expect(await loginStatus(username, password), username).toBe(401);
    }
  });

  // The migration ends no session, and the API still takes the tokens of the v1, which name the role.
  test('una sesión abierta antes de actualizar sigue abierta con el mismo rol, y la de un inactivo no vale', async ({ request }) => {
    const { snapshot } = state();
    const { users, superadmins, sessionsEnded } = accountsAfterStart(snapshot.invariants.users);
    expect(Object.keys(snapshot.sessions).sort()).toEqual(
      snapshot.invariants.users
        .filter((user) => user.hasPassword)
        .map((user) => user.username)
        .sort(),
    );
    for (const [username, token] of Object.entries(snapshot.sessions)) {
      const user = users.find((item) => item.username === username);
      expect(user, username).toBeDefined();
      if (!user) continue;
      if (user.active && !sessionsEnded.includes(username)) {
        const session = sessionOf({ ...user, superadmin: superadmins.includes(username) });
        expect(await getJson(request, token, '/api/auth/me'), username).toEqual({ ...session, multiSpace: false });
        // A route that works in the space of the session, and not only who it is of.
        expect((await getJson<{ total: number }>(request, token, '/api/tickets?archived=all')).total, username).toBe(snapshot.invariants.counts.Ticket);
      } else {
        const refused = await request.get('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
        expect(refused.status(), username).toBe(401);
        expect(((await refused.json()) as { message: string }).message).toBe('La sesión terminó o no es válida. Vuelve a ingresar.');
      }
    }
  });

  test('el admin del .env queda como superadministrador, o el log avisa que no hay ninguno, según la variante del respaldo', async ({ request }) => {
    const { snapshot, fixture } = state();
    test.skip(!fixture, 'Las variantes son del fixture.');
    if (!fixture) return;
    const documented = ENV_ADMIN_AFTER[snapshot.variant ?? ''];
    expect(documented, `variante sin resultado documentado aquí: ${snapshot.variant}`).toBeDefined();

    const { username } = fixture.admin;
    const marked = (await storedAccounts()).users.filter((user) => user.superadmin).map((user) => user.username);
    expect(marked).toEqual(documented.superadmin ? [username] : []);
    const session = await request.get('/api/auth/me', { headers: { Authorization: `Bearer ${snapshot.sessions[username]}` } });
    expect(session.status()).toBe(documented.sessionsGoOn ? 200 : 401);

    // An installation left without a superadmin says so in its log, and why; any other says nothing of it.
    const warnings = (await apiLog()).filter((line) => line.includes('WARN') && /superadmin/i.test(line));
    if (documented.superadmin) expect(warnings).toEqual([]);
    else expect(warnings.join('\n')).toContain('ADMIN_USERNAME');
  });
});
