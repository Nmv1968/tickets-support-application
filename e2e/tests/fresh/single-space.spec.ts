import { ADMIN_PASSWORD, ADMIN_USERNAME, STACK_ENV } from '../../support/env';
import { expect, test } from '../../support/fixtures';
import { SHORT_SCREENS, expectShortMenu } from '../../support/short-menu';
import { expectSingleSpace } from '../../support/single-space';

// The suite "fresh", what a new installation shows of its only space: nothing (docs/multi-tenant.md,
// Q16). The same is looked at in an updated one, in the suite "upgrade".

/** The two users of a new installation: the superadmin, who is a member of the space, and an agent. */
const PEOPLE = [
  { who: 'el superadmin', username: ADMIN_USERNAME.trim().toLowerCase(), password: ADMIN_PASSWORD, name: STACK_ENV.ADMIN_NAME ?? 'Administrador' },
  { who: 'un agente', username: (STACK_ENV.MCP_USERNAME || 'claude').trim().toLowerCase(), password: STACK_ENV.MCP_PASSWORD ?? '', name: STACK_ENV.MCP_NAME || 'Claude' },
];

test.describe('con un solo espacio', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const { who, ...person } of PEOPLE) {
    test(`${who} tiene las direcciones, los textos y las paradas del tabulador de la v1`, async ({ page }) => {
      expect(person.password, 'la contraseña del usuario: levanta la pila con npm run stack:up -- --mcp').not.toBe('');
      await expectSingleSpace(page, person);
    });

    for (const size of SHORT_SCREENS) {
      test(`${who}, a ${size.width} × ${size.height}, tiene las cuatro pantallas en "Menú"`, async ({ pageAs }) => {
        await expectShortMenu(await pageAs(person, { viewport: size, reducedMotion: 'reduce' }), size);
      });
    }
  }
});
