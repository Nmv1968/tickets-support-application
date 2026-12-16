import { storedAccounts } from '../../support/accounts';
import { auditRows, expectAuditKept, expectSpacesApart } from '../../support/database-rules';
import { ADMIN_USERNAME } from '../../support/env';
import { expect, test } from '../../support/fixtures';

// The suite "fresh", what the database of a new installation keeps by itself (docs/multi-tenant.md,
// phases 1E and 1F). Only reads: what it tries to write is refused, or undone.

test.describe('la base de datos de una instalación nueva', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('el rol del API solo lee las filas del espacio en el que trabaja', async () => {
    await expectSpacesApart();
  });

  test('nadie cambia ni borra la auditoría, ni el dueño de las tablas', async () => {
    await expectAuditKept();
  });

  test('la auditoría empieza con el superadministrador que creó el arranque', async () => {
    const username = ADMIN_USERNAME.trim().toLowerCase();
    const rows = await auditRows(`"action" LIKE 'seed.%'`);
    expect(rows).toEqual([
      {
        spaceId: null,
        spaceSlug: null,
        actorUserId: null,
        actorUsername: 'system',
        asSuperadmin: false,
        action: 'seed.superadmin_restored',
        targetType: 'user',
        targetId: expect.stringMatching(/^\d+$/),
        details: { username, how: 'created' },
        ip: null,
        userAgent: null,
      },
    ]);
    expect((await storedAccounts()).users.filter(({ superadmin }) => superadmin).map((user) => user.username)).toEqual([username]);
  });
});
