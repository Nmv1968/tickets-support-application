import { BadRequestException, ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { searchKey } from '../common/labels';
import { fakeAudit, fakeTenantPrisma, inSpace, missingRow, uniqueViolation } from '../common/testing';
import { spaceContext } from '../spaces/space-context';
import { CatalogController } from './catalog.controller';
import { ModuleInput, ModulesService } from './modules.service';
import { SlaService } from './sla.service';

// The requests of these tests run in space 1 (`inSpace`), as if JwtGuard had given it to them.

/** The controller over the fake tables `db`, the client of the database of its two services, which tell `audit` what they change. */
function controllerOver(db: object, audit = fakeAudit()): CatalogController {
  const { client } = fakeTenantPrisma(db);
  return new CatalogController(new ModulesService(client, audit.service), new SlaService(client, audit.service));
}

/** A module as an edit reads it before it writes, for the audit. */
const asItWas = { name: 'Compras', active: true, parent: null };

describe('module input', () => {
  /** What the person would read for this request body: the messages of the 400, none when it is accepted. */
  const errors = async (input: Record<string, unknown>): Promise<string[]> =>
    (await validate(plainToInstance(ModuleInput, input))).flatMap((error) => Object.values(error.constraints ?? {}));

  // Beyond 2147483647 the database cannot even hold the number.
  it.each([0, -1, 2_147_483_648, 99_999_999_999])('refuses %d as parent, an id no module can have', async (parentId) => {
    expect(await errors({ parentId })).toEqual(['El módulo padre no existe']);
  });

  it('accepts the id of a module as parent, and null for a top-level module', async () => {
    expect(await errors({ parentId: 1 })).toEqual([]);
    expect(await errors({ parentId: 2_147_483_647 })).toEqual([]);
    expect(await errors({ parentId: null })).toEqual([]);
  });
});

describe('module name', () => {
  /** The controller over a fake database that records what is written to the modules. */
  const setup = () => {
    const db = {
      systemModule: {
        create: jest.fn().mockResolvedValue({ id: 9, active: true }),
        findUniqueOrThrow: jest.fn().mockResolvedValue(asItWas),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    return { db, controller: controllerOver(db) };
  };
  const refusal = (name: string): string => `"${name}" no puede ser el nombre de un módulo: en los reportes ya significa que el caso no tiene ninguno`;

  // The reports of the dashboard put the cases without a module in a row called "Sin módulo". A
  // module with that name would give them two rows with the same label and different counts.
  it.each(['Sin módulo', 'SIN MODULO', ' sin   módulo '])('cannot be "%s", new or renamed: that is how the reports name the cases without a module', (name) => inSpace(1, async () => {
    const { db, controller } = setup();

    const created = await controller.createModule({ name }).catch((error: unknown) => error);
    const renamed = await controller.updateModule(3, { name }).catch((error: unknown) => error);

    for (const refused of [created, renamed]) {
      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused).toHaveProperty('message', refusal(name.trim()));
    }
    expect(db.systemModule.create).not.toHaveBeenCalled();
    expect(db.systemModule.update).not.toHaveBeenCalled();
  }));

  it('can be any other, also one that only starts like it, and is stored without the spaces around it', () => inSpace(1, async () => {
    const { db, controller } = setup();

    expect(await controller.createModule({ name: '  Sin módulo asignado ' })).toEqual({ id: 9 });
    await controller.updateModule(3, { name: ' Ventas ' });

    // With the key of the name, which no other module in the same place can have.
    expect(db.systemModule.create).toHaveBeenCalledWith({ data: { spaceId: 1, name: 'Sin módulo asignado', nameKey: 'sin modulo asignado', parentId: null } });
    expect(db.systemModule.update).toHaveBeenCalledWith({ where: { id: 3, spaceId: 1 }, data: { name: 'Ventas', nameKey: 'ventas', parentId: undefined, active: undefined } });
  }));

  it('is required for a new module', () => inSpace(1, async () => {
    const { db, controller } = setup();

    await expect(controller.createModule({ name: '   ' })).rejects.toThrow('El nombre es obligatorio');
    expect(db.systemModule.create).not.toHaveBeenCalled();
  }));
});

describe('module edit', () => {
  /** The controller over a fake database that records what is written to module 3. */
  const setup = () => {
    const db = { systemModule: { findUniqueOrThrow: jest.fn().mockResolvedValue(asItWas), update: jest.fn().mockResolvedValue({}) } };
    return { db, controller: controllerOver(db) };
  };

  // The checks of the request body let a null through, and the database does not take it in "active".
  it('reads a null "active" or name as "not sent"', () => inSpace(1, async () => {
    const { db, controller } = setup();

    await controller.updateModule(3, { name: null, active: null } as unknown as ModuleInput);

    expect(db.systemModule.update).toHaveBeenCalledWith({ where: { id: 3, spaceId: 1 }, data: { name: undefined, parentId: undefined, active: undefined } });
  }));

  it('deactivates a module, and makes it a top-level one when the parent is null', () => inSpace(1, async () => {
    const { db, controller } = setup();

    await controller.updateModule(3, { active: false, parentId: null });

    expect(db.systemModule.update).toHaveBeenCalledWith({ where: { id: 3, spaceId: 1 }, data: { parentId: null, active: false } });
  }));
});

describe('modules with the same name', () => {
  interface ModuleRow {
    id: number;
    name: string;
    nameKey: string;
    parentId: number | null;
    active: boolean;
  }
  const row = (id: number, name: string, parentId: number | null, active = true): ModuleRow => ({ id, name, nameKey: searchKey(name), parentId, active });

  /**
   * The controller over a fake table of modules with the unique index of the database: no two
   * modules with the same key of the name in the same place, the main modules (no parent) being
   * one place too (NULLS NOT DISTINCT).
   */
  const setup = () => {
    const rows = [row(1, 'Ventas', null), row(2, 'Compras', null), row(3, 'Facturas', 1), row(4, 'Notas de crédito', 1, false), row(5, 'Facturas', 2), row(6, 'Nómina', null, false)];
    const place = (data: Partial<ModuleRow>, own?: ModuleRow): Pick<ModuleRow, 'parentId' | 'nameKey'> => ({
      parentId: data.parentId === undefined ? (own?.parentId ?? null) : data.parentId,
      nameKey: data.nameKey ?? own?.nameKey ?? '',
    });
    const refusal = (wanted: Pick<ModuleRow, 'parentId' | 'nameKey'>, selfId: number | null): Error | null =>
      rows.some((other) => other.id !== selfId && other.parentId === wanted.parentId && other.nameKey === wanted.nameKey)
        ? uniqueViolation('SystemModule')
        : null;
    const withParent = (found: ModuleRow | undefined) => found && { ...found, parent: rows.find((other) => other.id === found.parentId) ?? null };
    const systemModule = {
      findUnique: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve(rows.find((each) => each.id === where.id) ?? null)),
      // What an edit reads of the module before it writes, for the audit.
      findUniqueOrThrow: jest.fn(({ where }: { where: { id: number } }) => {
        const found = withParent(rows.find((each) => each.id === where.id));
        if (!found) return Promise.reject(missingRow('SystemModule'));
        const { name, active, parent } = found;
        return Promise.resolve({ name, active, parent: parent && { id: parent.id, name: parent.name } });
      }),
      findFirst: jest.fn(({ where }: { where: { parentId: number | null; nameKey: string; id?: { not: number } } }) =>
        Promise.resolve(withParent(rows.find((each) => each.parentId === where.parentId && each.nameKey === where.nameKey && each.id !== where.id?.not)) ?? null),
      ),
      count: jest.fn(({ where }: { where: { parentId: number } }) => Promise.resolve(rows.filter((each) => each.parentId === where.parentId).length)),
      create: jest.fn(({ data }: { data: ModuleRow }) => {
        const refused = refusal(place(data), null);
        if (refused) return Promise.reject(refused);
        const created = { ...data, id: rows.length + 1, active: true };
        rows.push(created);
        return Promise.resolve(created);
      }),
      update: jest.fn(({ where, data }: { where: { id: number }; data: Partial<ModuleRow> }) => {
        const own = rows.find((each) => each.id === where.id);
        const refused = own ? refusal(place(data, own), own.id) : null;
        if (refused) return Promise.reject(refused);
        Object.assign(own ?? {}, Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)));
        return Promise.resolve(own);
      }),
    };
    const audit = fakeAudit();
    return { rows, systemModule, audit, controller: controllerOver({ systemModule }, audit) };
  };
  const refused = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined).catch((error: unknown) => error);

  it('can repeat a name in another place: a submodule of another module', () => inSpace(1, async () => {
    const { rows, controller } = setup();

    await controller.createModule({ name: 'Notas  de Crédito', parentId: 2 });

    expect(rows.filter((each) => each.nameKey === 'notas de credito').map((each) => [each.id, each.name, each.parentId])).toEqual([
      [4, 'Notas de crédito', 1],
      [7, 'Notas  de Crédito', 2],
    ]);
  }));

  // The unique index refuses the module, and the answer says where the other one is.
  it.each([
    ['a submodule', { name: 'FACTURAS', parentId: 1 }, 'Ya existe un módulo con ese nombre en Ventas'],
    ['a main module', { name: ' ventas ' }, 'Ya existe un módulo principal con ese nombre'],
    ['a main module, with a null parent', { name: 'Compras', parentId: null }, 'Ya existe un módulo principal con ese nombre'],
    ['a deactivated submodule', { name: 'notas de credito', parentId: 1 }, 'Ya existe un módulo con ese nombre en Ventas, pero está inactivo. Actívalo en Configuración > Módulos.'],
    ['a deactivated main module', { name: 'NOMINA' }, 'Ya existe un módulo principal con ese nombre, pero está inactivo. Actívalo en Configuración > Módulos.'],
  ])('cannot be new in the place of %s with that name', (_what, input, message) => inSpace(1, async () => {
    const { rows, controller } = setup();

    const failure = await refused(controller.createModule(input));

    expect(failure).toBeInstanceOf(ConflictException);
    expect(failure).toHaveProperty('message', message);
    expect(rows).toHaveLength(6);
  }));

  it('cannot take, by a rename, the name of another module of its place', () => inSpace(1, async () => {
    const { rows, controller } = setup();

    expect(await refused(controller.updateModule(3, { name: 'Notas de Credito' }))).toEqual(
      new ConflictException('Ya existe un módulo con ese nombre en Ventas, pero está inactivo. Actívalo en Configuración > Módulos.'),
    );
    expect(await refused(controller.updateModule(2, { name: 'ventas' }))).toEqual(new ConflictException('Ya existe un módulo principal con ese nombre'));
    expect(rows.map((each) => each.name)).toEqual(['Ventas', 'Compras', 'Facturas', 'Notas de crédito', 'Facturas', 'Nómina']);
  }));

  // "Compras > Facturas" moved under Ventas would be a second "Ventas > Facturas".
  it('cannot be moved where a module has its name, renamed or not', () => inSpace(1, async () => {
    const { rows, controller } = setup();

    expect(await refused(controller.updateModule(5, { parentId: 1 }))).toEqual(new ConflictException('Ya existe un módulo con ese nombre en Ventas'));
    expect(await refused(controller.updateModule(5, { parentId: 1, name: 'Notas de crédito' }))).toEqual(
      new ConflictException('Ya existe un módulo con ese nombre en Ventas, pero está inactivo. Actívalo en Configuración > Módulos.'),
    );
    expect(await refused(controller.updateModule(3, { parentId: null }))).toBeUndefined();
    expect(await refused(controller.updateModule(5, { parentId: null }))).toEqual(new ConflictException('Ya existe un módulo principal con ese nombre'));
    expect(rows.find((each) => each.id === 5)).toMatchObject({ name: 'Facturas', parentId: 2 });
  }));

  it('keeps its place and its name when the only module with them is itself', () => inSpace(1, async () => {
    const { rows, controller } = setup();

    await controller.updateModule(3, { name: 'FACTURAS', parentId: 1 });

    expect(rows.find((each) => each.id === 3)).toMatchObject({ name: 'FACTURAS', nameKey: 'facturas', parentId: 1 });
  }));

  it('passes on what is not a module with the same name in the same place', () => inSpace(1, async () => {
    const { systemModule, controller } = setup();
    const other = uniqueViolation('SystemModule', 'id');
    systemModule.create.mockRejectedValueOnce(other);

    expect(await refused(controller.createModule({ name: 'Bodega' }))).toBe(other);
    expect(systemModule.findFirst).not.toHaveBeenCalled();
  }));

  describe('in the audit', () => {
    const of = (id: number) => ({ target: { type: 'module', id }, spaceId: 1 });

    it('have a row when they are added and edited, with the module they are inside of', () => inSpace(1, async () => {
      const { audit, controller } = setup();

      await controller.createModule({ name: ' Bodega ' });
      await controller.createModule({ name: 'Pagos', parentId: 2 });
      await controller.updateModule(3, { name: 'Factura', active: false });
      await controller.updateModule(4, { parentId: 2, active: true });
      await controller.updateModule(5, { parentId: null });

      expect(audit.events).toEqual([
        { action: 'catalog.module.created', ...of(7), details: { name: 'Bodega', active: true, parent: null } },
        { action: 'catalog.module.created', ...of(8), details: { name: 'Pagos', active: true, parent: { id: 2, name: 'Compras' } } },
        { action: 'catalog.module.updated', ...of(3), details: { before: { name: 'Facturas', active: true }, after: { name: 'Factura', active: false } } },
        {
          action: 'catalog.module.updated',
          ...of(4),
          details: { before: { active: false, parent: { id: 1, name: 'Ventas' } }, after: { active: true, parent: { id: 2, name: 'Compras' } } },
        },
        { action: 'catalog.module.updated', ...of(5), details: { before: { parent: { id: 2, name: 'Compras' } }, after: { parent: null } } },
      ]);
    }));

    it('have none for what is refused, nor for an edit that leaves the module as it was', () => inSpace(1, async () => {
      const { audit, controller } = setup();

      for (const work of [
        () => controller.createModule({ name: 'VENTAS' }),
        () => controller.createModule({ name: 'Pagos', parentId: 99 }),
        () => controller.createModule({ name: 'Pagos', parentId: 3 }),
        () => controller.updateModule(2, { name: 'ventas' }),
        () => controller.updateModule(1, { parentId: 2 }),
        () => controller.updateModule(5, { parentId: 1 }),
        () => controller.updateModule(99, { name: 'Pagos' }),
      ]) {
        expect(await refused(work())).toBeInstanceOf(Error);
      }
      for (const same of [{}, { name: ' Facturas ', parentId: 1, active: true }, { name: null, active: null }]) await controller.updateModule(3, same as ModuleInput);
      await controller.updateModule(1, { parentId: null });

      expect(audit.events).toEqual([]);
    }));

    it('are not added nor edited when their row cannot be written', () => inSpace(1, async () => {
      const { audit, controller } = setup();
      const failure = new Error('sin auditoría');

      for (const work of [() => controller.createModule({ name: 'Bodega' }), () => controller.updateModule(3, { active: false })]) {
        audit.record.mockRejectedValueOnce(failure);
        expect(await refused(work())).toBe(failure);
      }
    }));
  });
});

// Each space has its catalog of modules. With one space, the only one of 1B, these are what keep
// a second one from showing through when there are more.
describe('modules of another space', () => {
  interface SpacedRow {
    id: number;
    spaceId: number;
    name: string;
    nameKey: string;
    parentId: number | null;
    active: boolean;
  }
  const rows: SpacedRow[] = [
    { id: 1, spaceId: 1, name: 'Ventas', nameKey: 'ventas', parentId: null, active: true },
    { id: 2, spaceId: 2, name: 'Compras', nameKey: 'compras', parentId: null, active: true },
    { id: 3, spaceId: 2, name: 'Ventas', nameKey: 'ventas', parentId: null, active: false },
  ];
  /** Like the database: the rows of the space a query names, and every row when it names none. */
  const ofSpace = (where: { spaceId?: number }) => rows.filter((each) => where.spaceId === undefined || each.spaceId === where.spaceId);

  const setup = () => {
    const systemModule = {
      findMany: jest.fn(({ where }: { where: { spaceId: number } }) => Promise.resolve(ofSpace(where))),
      findUnique: jest.fn(({ where }: { where: { id: number; spaceId?: number } }) => Promise.resolve(ofSpace(where).find((each) => each.id === where.id) ?? null)),
      findFirst: jest.fn(({ where }: { where: { spaceId?: number; parentId: number | null; nameKey: string } }) =>
        Promise.resolve(ofSpace(where).find((each) => each.parentId === where.parentId && each.nameKey === where.nameKey) ? { active: true, parent: null } : null),
      ),
      count: jest.fn().mockResolvedValue(0),
      // The unique index is per space: "Ventas" is taken in space 1.
      create: jest.fn(({ data }: { data: SpacedRow }) =>
        ofSpace(data).some((each) => each.parentId === data.parentId && each.nameKey === data.nameKey)
          ? Promise.reject(uniqueViolation('SystemModule'))
          : Promise.resolve({ ...data, id: 9 }),
      ),
    };
    return { systemModule, controller: controllerOver({ systemModule }) };
  };

  it('lists only the modules of the space of the request', () => inSpace(1, async () => {
    const { systemModule, controller } = setup();

    expect((await controller.modules('1')).map((module) => module.id)).toEqual([1]);
    expect(systemModule.findMany).toHaveBeenCalledWith({ where: { spaceId: 1 }, orderBy: { name: 'asc' } });
  }));

  // As a module that does not exist: the request learns nothing of the other space.
  it('cannot take a module of another space as parent', () => inSpace(1, async () => {
    const { systemModule, controller } = setup();

    await expect(controller.createModule({ name: 'Facturas', parentId: 2 })).rejects.toThrow(new BadRequestException('El módulo padre no existe'));
    expect(systemModule.create).not.toHaveBeenCalled();
  }));

  // The index refuses the name because of the module of space 1; the answer says that one is
  // active, not that the inactive one of space 2 is.
  it('answers a repeated name with the module of its own space', () => inSpace(1, async () => {
    const { systemModule, controller } = setup();

    await expect(controller.createModule({ name: 'VENTAS' })).rejects.toThrow(new ConflictException('Ya existe un módulo principal con ese nombre'));
    expect(systemModule.findFirst.mock.calls.map(([{ where }]) => where.spaceId)).toEqual([1]);
    // A name taken only in another space is free in this one.
    expect(await controller.createModule({ name: 'Compras' })).toEqual({ id: 9 });
    expect(systemModule.create).toHaveBeenLastCalledWith({ data: { spaceId: 1, name: 'Compras', nameKey: 'compras', parentId: null } });
  }));
});

describe('SLA of a space', () => {
  const setup = () => {
    /** The priority of each upsert, in order, and whether it ran in a transaction (the store has its tx). */
    const writes: { priority: string; inTransaction: boolean }[] = [];
    const slaPolicy = {
      findMany: jest.fn().mockResolvedValue([
        { spaceId: 1, priority: 'HIGH', hours: 8 },
        { spaceId: 1, priority: 'LOW', hours: 72 },
      ]),
      upsert: jest.fn((args: { create: { priority: string } }) => {
        writes.push({ priority: args.create.priority, inTransaction: spaceContext.getStore()?.tx !== undefined });
        return Promise.resolve(args);
      }),
    };
    const db = fakeTenantPrisma({ slaPolicy });
    const audit = fakeAudit();
    return { db, slaPolicy, audit, writes, controller: new CatalogController(new ModulesService(db.client, audit.service), new SlaService(db.client, audit.service)) };
  };

  it('reads the hours of the space of the request, 0 for a priority it gives none', () => inSpace(1, async () => {
    const { slaPolicy, controller } = setup();

    expect(await controller.sla()).toEqual([
      { priority: 'LOW', hours: 72 },
      { priority: 'MEDIUM', hours: 0 },
      { priority: 'HIGH', hours: 8 },
      { priority: 'CRITICAL', hours: 0 },
    ]);
    expect(slaPolicy.findMany).toHaveBeenCalledWith({ where: { spaceId: 1 } });
  }));

  it('saves the hours of each priority in the space of the request, by the pair of space and priority', () => inSpace(1, async () => {
    const { slaPolicy, controller } = setup();

    await controller.saveSla({ items: [{ priority: 'CRITICAL', hours: 2 }] });

    expect(slaPolicy.upsert).toHaveBeenCalledWith({
      where: { spaceId_priority: { spaceId: 1, priority: 'CRITICAL' } },
      create: { spaceId: 1, priority: 'CRITICAL', hours: 2 },
      update: { hours: 2 },
    });
  }));

  // All of them or none: a save that fails half way leaves every priority with the hours it had.
  it('saves the hours of every priority sent in one transaction', () => inSpace(1, async () => {
    const { db, writes, controller } = setup();

    await controller.saveSla({ items: [{ priority: 'CRITICAL', hours: 2 }, { priority: 'LOW', hours: 96 }] });

    expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([
      { priority: 'CRITICAL', inTransaction: true },
      { priority: 'LOW', inTransaction: true },
    ]);
  }));
});
