import { BASE_URL } from '../../support/env';
import { expect, test } from '../../support/fixtures';
import { browserWith, SESSION_COOKIE } from '../../support/session';
import { SHORT_SCREENS, expectShortMenu } from '../../support/short-menu';
import { expectSingleSpace } from '../../support/single-space';
import { accountsAfterStart, snapshotFixture, upgradeSnapshot } from '../../support/upgrade';

// The suite "upgrade", what an installation of the v1 notices of the spaces once it is updated: nothing
// (docs/multi-tenant.md, Q16), but the way of its superadmin to the console. Only reads.

/** One person of each role who can still log in after the update, with their password of before; none without a fixture. */
function people(): { who: string; username: string; password: string; name: string; administrator: boolean; superadmin: boolean }[] {
  const snapshot = upgradeSnapshot();
  const { users, superadmins } = accountsAfterStart(snapshot.invariants.users);
  const passwords = new Map((snapshotFixture(snapshot)?.users ?? []).map((user) => [user.username, user.password]));
  const able = users.flatMap((user) => {
    const password = passwords.get(user.username);
    return user.active && password ? [{ ...user, password, superadmin: superadmins.includes(user.username) }] : [];
  });
  return [
    { who: 'el superadmin', person: able.find((user) => user.superadmin) },
    { who: 'un administrador', person: able.find((user) => user.role === 'ADMIN' && !user.superadmin) },
    { who: 'un agente', person: able.find((user) => user.role === 'AGENT') },
  ].flatMap(({ who, person }) => (person ? [{ who, username: person.username, password: person.password, name: person.name, administrator: person.role === 'ADMIN', superadmin: person.superadmin }] : []));
}

test.describe('con un solo espacio', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('cada persona tiene las direcciones, los textos y las paradas del tabulador de la v1', async ({ browser }) => {
    test.slow();
    test.skip(!people().length, 'Copia de una instalación real: sin contraseñas.');
    for (const { who, ...person } of people()) {
      await test.step(who, async () => {
        const context = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } });
        try {
          await expectSingleSpace(await context.newPage(), person);
        } finally {
          await context.close();
        }
      });
    }
  });

  for (const size of SHORT_SCREENS) {
    test(`a ${size.width} × ${size.height}, cada persona tiene las cuatro pantallas en "Menú"`, async ({ pageAs }) => {
      test.skip(!people().length, 'Copia de una instalación real: sin contraseñas.');
      for (const { who, ...person } of people()) {
        await test.step(who, async () => {
          await expectShortMenu(await pageAs(person, { viewport: size, reducedMotion: 'reduce' }), size, person.superadmin);
        });
      }
    });
  }

  // What the browser kept before the update: the token as the v1 signed it, and the user with no more than a role.
  test('una pantalla abierta con la v1 sigue en su sesión tras actualizar, y su token sale del navegador', async ({ browser }) => {
    const snapshot = upgradeSnapshot();
    const { users, sessionsEnded } = accountsAfterStart(snapshot.invariants.users);
    const user = users.find((item) => item.active && item.username in snapshot.sessions && !sessionsEnded.includes(item.username));
    expect(user, 'alguien con una sesión de la v1 que sigue').toBeDefined();
    if (!user) return;
    const token = snapshot.sessions[user.username];
    const { sub: id } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { sub: number };
    const stored = { id, username: user.username, name: user.name, role: user.role };
    const context = await browser.newContext({ baseURL: BASE_URL, storageState: browserWith({ 'st.token': token, 'st.user': JSON.stringify(stored) }) });
    try {
      const page = await context.newPage();
      await page.goto('/tablero');
      await expect(page.getByRole('heading', { name: 'Tablero' })).toBeVisible();
      await expect(page.getByText('En vivo', { exact: true })).toBeVisible();
      await expect(page).toHaveURL('/tablero');
      expect(await page.evaluate(() => localStorage.getItem('st.token'))).toBeNull();
      expect((await context.cookies()).map((cookie) => cookie.name)).toEqual([expect.stringMatching(SESSION_COOKIE)]);
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Tablero' })).toBeVisible();
    } finally {
      await context.close();
    }
  });
});
