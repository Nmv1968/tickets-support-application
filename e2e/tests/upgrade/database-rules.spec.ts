import { auditRows, expectAuditKept, expectSpacesApart } from '../../support/database-rules';
import { expect, test } from '../../support/fixtures';
import { snapshotFixture, upgradeSnapshot } from '../../support/upgrade';

// The suite "upgrade", what the database keeps by itself once a v1 is updated (docs/multi-tenant.md,
// phases 1E and 1F): its data, which the v1 stored without any of these rules, is held by them too.
// Only reads: what it tries to write is refused, or undone.

/**
 * How the start-up made the admin of the .env the superadmin, by variant of the fixture, as the table of
 * seedSuperadmin in docs/multi-tenant.md 6.1 says; null where it left it alone.
 */
const SUPERADMIN_MADE: Record<string, 'marked' | 'restored' | null> = {
  '': 'marked',
  'env-admin-inactive': null,
  'env-admin-agent': null,
  'no-active-admin': 'restored',
  'many-cases': 'marked',
};

test.describe('la base de datos de una instalación v1 actualizada', () => {
  test('el rol del API solo lee las filas del espacio en el que trabaja', async () => {
    await expectSpacesApart();
  });

  test('nadie cambia ni borra la auditoría, ni el dueño de las tablas', async () => {
    await expectAuditKept();
  });

  test('la auditoría dice cómo llegó a ser superadministrador el admin del .env, según la variante del respaldo', async () => {
    const snapshot = upgradeSnapshot();
    const fixture = snapshotFixture(snapshot);
    test.skip(!fixture, 'Las variantes son del fixture.');
    if (!fixture) return;
    const how = SUPERADMIN_MADE[snapshot.variant ?? ''];
    expect(how, `variante sin resultado documentado aquí: ${snapshot.variant}`).toBeDefined();

    // The assistant of the fixture already was as it has to be: it leaves no row.
    const rows = await auditRows(`"action" LIKE 'seed.%'`);
    expect(rows.map(({ spaceId, actorUsername, action, targetType, details }) => ({ spaceId, actorUsername, action, targetType, details }))).toEqual(
      how ? [{ spaceId: null, actorUsername: 'system', action: 'seed.superadmin_restored', targetType: 'user', details: { username: fixture.admin.username, how } }] : [],
    );
  });
});
