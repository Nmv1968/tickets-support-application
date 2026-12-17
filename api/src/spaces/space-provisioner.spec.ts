import { searchKey } from '../common/labels';
import { OPEN_SPACE } from './access';
import { spaceContext } from './space-context';
import { INITIAL_MODULES, INITIAL_SLA, SYSTEM_ROLE_NAMES, SpaceProvisioner } from './space-provisioner';
import type { TenantPrisma } from './tenant-prisma';

describe('SpaceProvisioner', () => {
  /**
   * The tables the provisioner writes, recorded. `modules` is how many modules each space has.
   * `contexts` says, for each call to a table of a space, the space of the context it ran in, as
   * TenantPrisma would take it (null: none).
   */
  const setup = (spaces: number[] = [], modules: Record<number, number> = {}) => {
    const contexts: (number | null)[] = [];
    const inContext = <T>(result: T): Promise<T> => {
      contexts.push(spaceContext.getStore()?.spaceId ?? null);
      return Promise.resolve(result);
    };
    const db = {
      space: { findMany: jest.fn().mockResolvedValue(spaces.map((id) => ({ id }))) },
      spaceRole: { createMany: jest.fn<Promise<{ count: number }>, [unknown]>(() => inContext({ count: 0 })) },
      slaPolicy: { createMany: jest.fn<Promise<{ count: number }>, [unknown]>(() => inContext({ count: 0 })) },
      systemModule: {
        count: jest.fn(({ where }: { where: { spaceId: number } }) => inContext(modules[where.spaceId] ?? 0)),
        createMany: jest.fn<Promise<{ count: number }>, [unknown]>(() => inContext({ count: 0 })),
      },
    };
    return { db, contexts, provisioner: new SpaceProvisioner(db as unknown as TenantPrisma) };
  };

  // The names and the keys the migration gave space 1, or a space would have two of each.
  it('gives a space the system roles it lacks, without permissions, and keeps the ones it has', async () => {
    const { db, contexts, provisioner } = setup();

    await provisioner.provision(4);

    expect(db.spaceRole.createMany.mock.calls).toEqual([
      [
        {
          data: [
            { spaceId: 4, systemKey: 'ADMIN', name: 'Administrador', nameKey: 'administrador' },
            { spaceId: 4, systemKey: 'AGENT', name: 'Agente', nameKey: 'agente' },
          ],
          skipDuplicates: true,
        },
      ],
    ]);
    expect(SYSTEM_ROLE_NAMES).toEqual({ ADMIN: 'Administrador', AGENT: 'Agente' });
    expect(contexts).toEqual([4, 4]);
  });

  // In one statement that skips the priorities the space already has: hours a team changed stay.
  it('gives a space the hours of each priority it lacks, and keeps the ones it has', async () => {
    const { db, provisioner } = setup();

    await provisioner.provision(4);

    expect(db.slaPolicy.createMany).toHaveBeenCalledWith({
      data: [
        { spaceId: 4, priority: 'LOW', hours: 72 },
        { spaceId: 4, priority: 'MEDIUM', hours: 24 },
        { spaceId: 4, priority: 'HIGH', hours: 8 },
        { spaceId: 4, priority: 'CRITICAL', hours: 4 },
      ],
      skipDuplicates: true,
    });
    expect(INITIAL_SLA).toEqual({ CRITICAL: 4, HIGH: 8, MEDIUM: 24, LOW: 72 });
    expect(db.systemModule.count).not.toHaveBeenCalled();
    expect(db.systemModule.createMany).not.toHaveBeenCalled();
  });

  // The unique index of the modules compares the keys of their names: one left out would make the
  // first start fail.
  it('gives a space without modules the initial ones when asked, each with the key of its name', async () => {
    const { db, contexts, provisioner } = setup();

    await provisioner.provision(4, { modules: true });

    // Each statement in the space it writes, with no context of the caller (the start of the API has none).
    expect(contexts).toEqual([4, 4, 4, 4]);

    const [[{ data, skipDuplicates }]] = db.systemModule.createMany.mock.calls as [[{ data: { spaceId: number; name: string; nameKey: string; parentId?: number }[]; skipDuplicates: boolean }]];
    expect(data).toHaveLength(19);
    expect(data.map((module) => module.name)).toEqual(INITIAL_MODULES);
    expect(data.find((module) => module.name === 'Órdenes de trabajo')).toEqual({ spaceId: 4, name: 'Órdenes de trabajo', nameKey: 'ordenes de trabajo' });
    expect(data.every((module) => module.spaceId === 4 && module.nameKey === searchKey(module.name) && module.parentId === undefined)).toBe(true);
    expect(new Set(data.map((module) => module.nameKey)).size).toBe(data.length);
    expect(skipDuplicates).toBe(true);
  });

  it('gives no module to a space that has any', async () => {
    const { db, provisioner } = setup([], { 4: 1 });

    await provisioner.provision(4, { modules: true });

    expect(db.systemModule.count).toHaveBeenCalledWith({ where: { spaceId: 4 } });
    expect(db.systemModule.createMany).not.toHaveBeenCalled();
  });

  // On every start, whatever the ids of the spaces: the first one need not be 1.
  it('completes the system roles and the SLA of every open space, and never adds modules to them', async () => {
    const { db, contexts, provisioner } = setup([2, 5]);

    await provisioner.provisionAll();

    expect(contexts).toEqual([2, 2, 5, 5]);

    expect(db.space.findMany).toHaveBeenCalledWith({ where: OPEN_SPACE, select: { id: true }, orderBy: { id: 'asc' } });
    for (const table of [db.spaceRole, db.slaPolicy]) {
      expect(table.createMany.mock.calls.map(([{ data }]: [{ data: { spaceId: number }[] }]) => [...new Set(data.map((row) => row.spaceId))])).toEqual([[2], [5]]);
    }
    expect(db.systemModule.createMany).not.toHaveBeenCalled();
  });

  it('does nothing when there is no space', async () => {
    const { db, provisioner } = setup([]);

    await provisioner.provisionAll();

    expect(db.spaceRole.createMany).not.toHaveBeenCalled();
    expect(db.slaPolicy.createMany).not.toHaveBeenCalled();
  });
});
