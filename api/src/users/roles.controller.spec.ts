import { SYSTEM_PERMISSIONS } from '../common/permissions';
import { TEST_SPACE, fakeTenantPrisma, inRequests } from '../common/testing';
import { RolesController } from './roles.controller';
import { RolesService } from './roles.service';

describe('the roles of the space', () => {
  it('are answered with their permissions by the keys of the API: the code gives those of the system roles', async () => {
    const db = fakeTenantPrisma({
      spaceRole: {
        findMany: jest.fn().mockResolvedValue([
          { id: 3, spaceId: TEST_SPACE, name: 'Administrador', nameKey: 'administrador', systemKey: 'ADMIN', permissions: [] },
          { id: 4, spaceId: TEST_SPACE, name: 'Agente', nameKey: 'agente', systemKey: 'AGENT', permissions: [] },
          { id: 9, spaceId: TEST_SPACE, name: 'Importador', nameKey: 'importador', systemKey: null, permissions: ['IMPORTAR'] },
        ]),
      },
    });
    const controller = inRequests(new RolesController(new RolesService(db.client)));

    expect(await controller.list()).toEqual([
      { id: 3, name: 'Administrador', systemKey: 'ADMIN', permissions: SYSTEM_PERMISSIONS.ADMIN },
      { id: 4, name: 'Agente', systemKey: 'AGENT', permissions: SYSTEM_PERMISSIONS.AGENT },
      // With what it implies.
      { id: 9, name: 'Importador', systemKey: null, permissions: ['casos.ver', 'importar'] },
    ]);
    // The system ones first, administrator and agent, then the ones of the team by name.
    expect(db.spaceRole.findMany).toHaveBeenCalledWith({ orderBy: [{ systemKey: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }] });
  });
});
