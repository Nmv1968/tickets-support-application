import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ASSIGNEES } from '../assignees/assignees.service';
import { spaceContext } from '../spaces/space-context';
import { NamedCatalogService, RENAME_TRANSACTION_TIMEOUT, entryDto, labelOfNone, requiredName, tidyName, usableName } from './named-catalog';
import { PERMISSION_KEYS } from './permissions';
import type { PermissionKey } from './permissions';
import { TEST_SPACE, catalogTable, fakeAudit, fakeTenantPrisma, inSpace, testUser, uniqueViolation } from './testing';

// What the catalogs share. The routes of `NamedCatalogService` are gone through by the specs of
// the companies, the responsibles and the support types, each with its own rules; here is what
// does not depend on them.

describe('a name of a catalog', () => {
  const NONE = labelOfNone('Sin tipo', 'un tipo de soporte');

  it('is stored without spaces around it, and with single spaces inside', () => {
    expect(tidyName('  Beta \t  Sur\n')).toBe('Beta Sur');
    expect(usableName('  Beta   Sur ')).toBe('Beta Sur');
  });

  // `@IsOptional()` lets a null through, and a name cannot be empty.
  it.each([undefined, null, '', '   '])('reads %p as not sent', (sent) => {
    expect(usableName(sent)).toBeNull();
  });

  it('is required for a new entry, in Spanish', () => {
    expect(() => requiredName('   ')).toThrow(BadRequestException);
    expect(() => requiredName(null)).toThrow('El nombre es obligatorio');
  });

  // The label the reports give the cases without an entry, however it is written: the refusal quotes the name as it would be stored.
  it.each(['Sin tipo', 'SIN  TIPO', ' sin tipo '])('cannot be the label of the cases without one ("%s")', (sent) => {
    expect(() => usableName(sent, NONE)).toThrow(new BadRequestException(`"${tidyName(sent)}" no puede ser el nombre de un tipo de soporte: en los reportes ya significa que el caso no tiene ninguno`));
    expect(() => requiredName(sent, NONE)).toThrow(BadRequestException);
  });

  it('can start or end like that label', () => {
    expect(usableName('Sin tipo definido', NONE)).toBe('Sin tipo definido');
    expect(NONE.means('Sin tipos')).toBe(false);
  });

  // The modules keep the spaces inside their names as they were sent.
  it('is tidied the way the catalog says', () => {
    const trimmed = (text: string): string => text.trim();

    expect(usableName('  Notas  de crédito ', NONE, trimmed)).toBe('Notas  de crédito');
    expect(requiredName(' Ventas ', undefined, trimmed)).toBe('Ventas');
  });
});

describe('an entry as the API answers it', () => {
  const row = { id: 3, name: 'Acme', active: false, _count: { tickets: 2 } };

  // The answers of the catalogs keep the order of their fields of before: the clients see the same text.
  it('has its fields in the order the API has always given them', () => {
    expect(JSON.stringify(entryDto(row))).toBe('{"id":3,"name":"Acme","active":false,"tickets":2}');
  });

  it('puts the fields of its own of a catalog after the name', () => {
    expect(JSON.stringify(entryDto(row, { color: '#1a2b3c' }))).toBe('{"id":3,"name":"Acme","color":"#1a2b3c","active":false,"tickets":2}');
  });
});

// Every member gets the list, whatever their role: the screens need the names. How many cases a company reports
// is for who sees the cases or their figures, and for who edits the catalogs (docs/multi-tenant.md 4).
describe('the number of cases of each entry', () => {
  const ana = { id: 1, name: 'Ana', active: true, _count: { tickets: 3 } };
  const listFor = (permissions: PermissionKey[]): Promise<object[]> =>
    inSpace(TEST_SPACE, () => {
      const db = fakeTenantPrisma({ assignee: catalogTable('Assignee', 'nameKey', [ana]) });
      return new NamedCatalogService(db.client, fakeAudit().service, ASSIGNEES).list(testUser({ role: null, permissions }));
    });

  it.each(PERMISSION_KEYS.map((key) => [key, ['casos.ver', 'dashboard.ver', 'catalogos.editar'].includes(key)] as const))('with only %s: %p', async (key, counted) => {
    const entry = { id: 1, name: 'Ana', active: true };
    // As it is sent: without the field, and not with an empty one.
    expect(JSON.stringify(await listFor([key]))).toBe(JSON.stringify([counted ? { ...entry, tickets: 3 } : entry]));
  });
});

// The specs of each catalog go through a fake table with the unique index of its key. These are
// the refusals of the database that are not the one of the name. A real database, with the index
// per space, is in src/database/named-catalog.db-spec.ts.
describe('a write the database refuses', () => {
  const failing = (error: unknown) => {
    const assignee = {
      create: jest.fn().mockRejectedValue(error),
      update: jest.fn().mockRejectedValue(error),
      findUnique: jest.fn().mockResolvedValue({ id: 4, name: 'Beto', active: true, _count: { tickets: 0 } }),
      findFirst: jest.fn().mockResolvedValue({ active: false }),
    };
    const audit = fakeAudit();
    return { assignee, audit, catalog: new NamedCatalogService(fakeTenantPrisma({ assignee }).client, audit.service, ASSIGNEES) };
  };
  const known = (code: string, target: string[]): Prisma.PrismaClientKnownRequestError =>
    new Prisma.PrismaClientKnownRequestError('refused', { code, clientVersion: Prisma.prismaVersion.client, meta: { target } });

  // The index is per space: the key of the name alone is no unique key of the table, so the other
  // entry is looked for in the space of the request, by the key (a findUnique by the key alone
  // compiles, and Prisma refuses it as the API runs: a 500 in place of the 409).
  it('is told apart by the index of the key of the name, which it reads the other entry of the space by', () => inSpace(TEST_SPACE, async () => {
    const { assignee, catalog } = failing(uniqueViolation('Assignee'));

    await expect(catalog.create({ name: ' Ana  Pérez ' })).rejects.toThrow(new ConflictException(ASSIGNEES.messages.takenInactive));
    expect(assignee.findFirst).toHaveBeenCalledWith({ where: { spaceId: TEST_SPACE, nameKey: 'ana perez' }, select: { active: true } });
  }));

  // Gone between the refusal and the reading (deleted meanwhile): it was there, and it was taken.
  it('says the name is taken when the other entry cannot be read any more', () => inSpace(TEST_SPACE, async () => {
    const { assignee, catalog } = failing(uniqueViolation('Assignee', 'spaceId', 'nameKey'));
    assignee.findFirst.mockResolvedValue(null);

    await expect(catalog.update(4, { name: 'Ana' })).rejects.toThrow(new ConflictException(ASSIGNEES.messages.taken));
  }));

  it.each([
    ['another unique index', known('P2002', ['email'])],
    ['a missing row', known('P2025', [])],
    ['an error that is not of Prisma', new Error('connection lost')],
  ])('passes %s on as it is, for the filter of Prisma errors or as a 500', (_what, error) => inSpace(TEST_SPACE, async () => {
    const { assignee, audit, catalog } = failing(error);

    await expect(catalog.create({ name: 'Ana' })).rejects.toBe(error);
    await expect(catalog.update(4, { name: 'Ana' })).rejects.toBe(error);
    expect(assignee.findFirst).not.toHaveBeenCalled();
    // Nothing changed: nothing to tell.
    expect(audit.record).not.toHaveBeenCalled();
  }));

  // A write that changes no name cannot repeat one.
  it('is not taken for a repeated name when the edit sends no name', () => inSpace(TEST_SPACE, async () => {
    const refusal = uniqueViolation('Assignee', 'spaceId', 'nameKey');
    const { catalog } = failing(refusal);

    await expect(catalog.update(4, { active: false })).rejects.toBe(refusal);
  }));
});

// A catalog whose renames owe writes to the cases of the entry, as the companies do (their search
// keys): the entry and its cases change in one transaction, and a name the index refuses is worked
// out after it.
describe('a rename that owes writes to the cases', () => {
  /** Where a call runs: in the transaction of the rename (the store has its tx), or alone. */
  const place = (): string => (spaceContext.getStore()?.tx ? 'in the transaction' : 'alone');
  const setup = (refusal?: Error) => {
    const calls: string[] = [];
    const assignee = {
      findUnique: jest.fn().mockResolvedValue({ id: 4, name: 'Beto', active: true, _count: { tickets: 2 } }),
      update: jest.fn(() => {
        calls.push(`update ${place()}`);
        return refusal ? Promise.reject(refusal) : Promise.resolve({ id: 4, name: 'Ana', active: true, _count: { tickets: 2 } });
      }),
      findFirst: jest.fn(() => {
        calls.push(`findFirst ${place()}`);
        return Promise.resolve({ active: true });
      }),
    };
    const renameWrites = jest.fn(() => {
      calls.push(`renameWrites ${place()}`);
      return Promise.resolve(2);
    });
    const db = fakeTenantPrisma({ assignee });
    const audit = fakeAudit();
    return { db, audit, calls, renameWrites, catalog: new NamedCatalogService(db.client, audit.service, { ...ASSIGNEES, renameWrites }) };
  };

  it('renames the entry and writes to its cases in one transaction, which may last as long as a statement', () => inSpace(TEST_SPACE, async () => {
    const { db, audit, calls, renameWrites, catalog } = setup();

    expect(await catalog.update(4, { name: ' Ana ' })).toEqual({ id: 4, name: 'Ana', active: true, tickets: 2 });

    expect(calls).toEqual(['update in the transaction', 'renameWrites in the transaction']);
    expect(renameWrites).toHaveBeenCalledWith(db.tx, { id: 4, spaceId: TEST_SPACE }, 'Ana');
    expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(db.tenantTransaction.mock.calls[0][1]).toEqual({ timeout: RENAME_TRANSACTION_TIMEOUT });
    // Its row of the audit goes with them, and says how many cases it wrote.
    expect(audit.events).toEqual([
      {
        action: 'catalog.assignee.updated',
        target: { type: 'assignee', id: 4 },
        details: { before: { name: 'Beto' }, after: { name: 'Ana' }, reindexedCases: 2 },
        spaceId: TEST_SPACE,
      },
    ]);
  }));

  // The refusal ends the transaction: PostgreSQL runs nothing more in it, and the cases keep their keys.
  it('touches no case when the index refuses the name, and reads the other entry after the transaction', () => inSpace(TEST_SPACE, async () => {
    const { audit, calls, renameWrites, catalog } = setup(uniqueViolation('Assignee', 'spaceId', 'nameKey'));

    await expect(catalog.update(4, { name: 'Ana' })).rejects.toThrow(new ConflictException(ASSIGNEES.messages.taken));

    expect(renameWrites).not.toHaveBeenCalled();
    expect(calls).toEqual(['update in the transaction', 'findFirst alone']);
    expect(audit.events).toEqual([]);
  }));

  it('writes nothing to them in an edit that sends no name, whose transaction has the time of any other', () => inSpace(TEST_SPACE, async () => {
    const { db, audit, calls, renameWrites, catalog } = setup();

    await catalog.update(4, { active: false });

    expect(calls).toEqual(['update in the transaction']);
    expect(renameWrites).not.toHaveBeenCalled();
    expect(db.tenantTransaction.mock.calls.map(([, options]) => options)).toEqual([undefined]);
    expect(audit.events).toMatchObject([{ details: { before: { active: true }, after: { active: false } } }]);
  }));

  // The same name, sent with something else: no case was found by another one before.
  it('counts no case for the audit when the name sent is the one it had', () => inSpace(TEST_SPACE, async () => {
    const { audit, catalog } = setup();

    await catalog.update(4, { name: 'Beto', active: false });
    await catalog.update(4, { name: 'Beto' });

    expect(audit.events.map(({ details }) => details)).toEqual([{ before: { active: true }, after: { active: false } }]);
  }));
});
